/**
 * ObligationIndexer — maintains an in-memory, tiered index of every
 * obligation (loan position) in a Suilend lending market.
 *
 * Latency model:
 *  - SLOW PATH (minutes): full crawl of all obligations over RPC, then
 *    scoring and tier assignment. Expensive but infrequent.
 *  - FAST PATH (every tick, ~milliseconds): re-parse only HOT/WARM
 *    obligations against reserve data whose prices are patched with the
 *    freshest Pyth prices. Pure CPU, no RPC, so it fits comfortably
 *    inside a 500ms tick.
 *  - VERIFY (per candidate): before submitting, the top candidates are
 *    re-fetched on-chain (raced across endpoints) to avoid burning gas
 *    on stale liquidations someone else already took.
 */
import BigNumber from 'bignumber.js';
import type { CoinMetadata } from '@mysten/sui/client';
import {
  SuilendClient,
  parseObligation,
  parseReserve,
  fetchAllObligationsForMarketWithHandler,
} from '@suilend/sdk';
import type { Obligation } from '@suilend/sdk/_generated/suilend/obligation/structs';
import { Logger } from '../utils/logger';
import { RpcRacer } from './RpcRacer';
import { PriceWatcher, normalizeFeedId } from './PriceWatcher';
import { IndexedObligation, WatchTier } from './types';

const logger = Logger.getInstance('ObligationIndexer');

type ParsedReserveMap = Record<string, ReturnType<typeof parseReserve>>;

export class ObligationIndexer {
  private suilend: SuilendClient;
  private racer: RpcRacer;
  private prices: PriceWatcher;
  private hotThreshold: number;
  private warmThreshold: number;

  private reserveMap: ParsedReserveMap = {};
  private coinMetadataCache = new Map<string, CoinMetadata>();
  private obligations = new Map<string, IndexedObligation>();
  private lastCrawlMs = 0;

  constructor(params: {
    suilend: SuilendClient;
    racer: RpcRacer;
    prices: PriceWatcher;
    hotThreshold: number;
    warmThreshold: number;
  }) {
    this.suilend = params.suilend;
    this.racer = params.racer;
    this.prices = params.prices;
    this.hotThreshold = params.hotThreshold;
    this.warmThreshold = params.warmThreshold;
  }

  /** Pyth feed ids for every reserve in the market (hex, no 0x). */
  get priceFeedIds(): string[] {
    return Object.values(this.reserveMap).map((r) => normalizeFeedId(r.priceIdentifier));
  }

  get reserves(): ParsedReserveMap {
    return this.reserveMap;
  }

  counts(): Record<WatchTier | 'total', number> {
    const c = { HOT: 0, WARM: 0, COLD: 0, total: this.obligations.size };
    for (const o of this.obligations.values()) c[o.tier] += 1;
    return c;
  }

  /**
   * Parse all reserves in the lending market, fetching coin metadata once
   * per coin type (cached across crawls).
   */
  async refreshReserves(): Promise<void> {
    const rawReserves = this.suilend.lendingMarket.reserves as any[];
    const metadataMap: Record<string, CoinMetadata> = {};

    await Promise.all(
      rawReserves.map(async (reserve) => {
        const coinType = `0x${reserve.coinType.name}`;
        if (!this.coinMetadataCache.has(coinType)) {
          try {
            const md = await this.racer.read((c) => c.getCoinMetadata({ coinType }));
            if (md) this.coinMetadataCache.set(coinType, md);
          } catch (e) {
            logger.warn('Coin metadata fetch failed, using fallback', { coinType });
          }
          if (!this.coinMetadataCache.has(coinType)) {
            // parseReserve only needs decimals/symbol; synthesize if RPC fails.
            this.coinMetadataCache.set(coinType, {
              decimals: Number(reserve.mintDecimals),
              name: coinType.split('::').pop() ?? coinType,
              symbol: coinType.split('::').pop() ?? coinType,
              description: '',
              iconUrl: null,
              id: null,
            });
          }
        }
        metadataMap[coinType] = this.coinMetadataCache.get(coinType)!;
      })
    );

    const map: ParsedReserveMap = {};
    for (const reserve of rawReserves) {
      const parsed = parseReserve(reserve, metadataMap);
      map[parsed.coinType] = parsed;
    }
    this.reserveMap = map;
  }

  /**
   * FAST PATH: overwrite parsed reserve prices with the freshest Pyth
   * prices. parseObligation derives every USD figure from these fields,
   * so a subsequent rescore() reprices the whole watchlist in memory.
   */
  applyLivePrices(): number {
    let patched = 0;
    for (const reserve of Object.values(this.reserveMap)) {
      const live = this.prices.getPrice(reserve.priceIdentifier);
      if (live === undefined || live <= 0) continue;
      const price = new BigNumber(live);
      // Preserve the protocol's conservative min/max semantics: the
      // spread between spot and smoothed price is kept as a band.
      const smoothed = reserve.smoothedPrice ?? price;
      reserve.price = price;
      reserve.minPrice = BigNumber.min(price, smoothed);
      reserve.maxPrice = BigNumber.max(price, smoothed);
      patched += 1;
    }
    return patched;
  }

  private score(raw: Obligation<string>): IndexedObligation {
    const parsed = parseObligation(raw, this.reserveMap);
    const weighted = parsed.weightedBorrowsUsd.toNumber();
    const unhealthy = parsed.unhealthyBorrowValueUsd.toNumber();
    const riskRatio = unhealthy > 0 ? weighted / unhealthy : 0;
    const tier: WatchTier =
      riskRatio >= this.hotThreshold ? 'HOT' : riskRatio >= this.warmThreshold ? 'WARM' : 'COLD';
    return {
      id: parsed.id,
      raw,
      parsed,
      riskRatio,
      weightedBorrowsUsd: weighted,
      unhealthyBorrowValueUsd: unhealthy,
      tier,
      lastScoredMs: Date.now(),
    };
  }

  /**
   * SLOW PATH: crawl every obligation in the market and (re)build the
   * tiered index. Obligations with no debt are skipped — they can never
   * be liquidated.
   */
  async fullCrawl(): Promise<void> {
    const t0 = Date.now();
    await this.refreshReserves();

    const next = new Map<string, IndexedObligation>();
    let seen = 0;
    await fetchAllObligationsForMarketWithHandler(
      this.racer.fastestClient(),
      this.suilend.lendingMarket.id,
      (this.suilend.lendingMarket as any).$typeArgs?.[0] ??
        (this.suilend.lendingMarket as any).$typeName,
      async (chunk: Obligation<string>[]) => {
        for (const raw of chunk) {
          seen += 1;
          if (!raw.borrows || raw.borrows.length === 0) continue;
          try {
            const indexed = this.score(raw);
            next.set(indexed.id, indexed);
          } catch {
            /* unparseable obligation (e.g. deprecated reserve) — skip */
          }
        }
      }
    );

    this.obligations = next;
    this.lastCrawlMs = Date.now();
    logger.info('Full crawl complete', {
      crawlMs: Date.now() - t0,
      scanned: seen,
      indexed: next.size,
      tiers: this.counts(),
    });
  }

  get msSinceCrawl(): number {
    return this.lastCrawlMs === 0 ? Infinity : Date.now() - this.lastCrawlMs;
  }

  /**
   * FAST PATH: rescore HOT and WARM obligations against the (price-patched)
   * reserve map and return liquidatable candidates, most valuable first.
   */
  rescoreWatchlist(): IndexedObligation[] {
    const candidates: IndexedObligation[] = [];
    for (const entry of this.obligations.values()) {
      if (entry.tier === 'COLD') continue;
      let updated: IndexedObligation;
      try {
        updated = this.score(entry.raw);
      } catch {
        continue;
      }
      // Tiers only ratchet up outside a crawl: a WARM position that
      // crossed the HOT threshold is promoted immediately, demotion
      // waits for the next crawl (cheap insurance against flapping).
      if (tierRank(updated.tier) < tierRank(entry.tier)) updated.tier = entry.tier;
      this.obligations.set(entry.id, updated);
      if (updated.riskRatio >= 1) candidates.push(updated);
    }
    candidates.sort((a, b) => b.weightedBorrowsUsd - a.weightedBorrowsUsd);
    return candidates;
  }

  /**
   * VERIFY: re-fetch a candidate on-chain (raced) and rescore from truth.
   * Returns null if it is no longer liquidatable (already taken/repaid).
   */
  async verifyOnChain(id: string): Promise<IndexedObligation | null> {
    try {
      const raw = await this.racer.read((client) =>
        SuilendClient.getObligation(id, (this.suilend.lendingMarket as any).$typeArgs ?? [], client)
      );
      const updated = this.score(raw);
      this.obligations.set(id, updated);
      return updated.riskRatio >= 1 ? updated : null;
    } catch (e) {
      logger.warn('On-chain verification failed', {
        obligation: id,
        error: e instanceof Error ? e.message : String(e),
      });
      return null;
    }
  }
}

function tierRank(t: WatchTier): number {
  return t === 'HOT' ? 2 : t === 'WARM' ? 1 : 0;
}

export default ObligationIndexer;
