/**
 * LiquidationBot — orchestrates the fast liquidation loop.
 *
 * Target cadence is one full evaluation every ~500ms:
 *
 *   phase            budget   how it stays inside the budget
 *   ---------------  -------  ----------------------------------------------
 *   price refresh    ~0ms     pushed by PriceWatcher (Hermes stream), not
 *                             pulled inside the tick
 *   rescore          <30ms    pure in-memory re-parse of HOT/WARM positions
 *   verify           <200ms   only the top N candidates, raced across the
 *                             two fastest RPC endpoints
 *   execute          async    fire-and-track; does not block the next tick
 *
 * A price move on any watched feed triggers an immediate out-of-band tick
 * (coalesced), so the bot's reaction time to the event that actually
 * creates liquidations — an oracle move — is bounded by the stream
 * latency, not the tick interval.
 */
import { SuilendClient } from '@suilend/sdk';
import { Logger } from '../utils/logger';
import { RpcRacer } from './RpcRacer';
import { PriceWatcher } from './PriceWatcher';
import { ObligationIndexer } from './ObligationIndexer';
import { FlashLiquidator, normalizeType } from './FlashLiquidator';
import {
  BotConfig,
  DEFAULT_BOT_CONFIG,
  IndexedObligation,
  LiquidationOpportunity,
  TickTimings,
} from './types';

const logger = Logger.getInstance('LiquidationBot');

export class LiquidationBot {
  private config: BotConfig;
  private racer: RpcRacer;
  private prices: PriceWatcher;
  private suilend!: SuilendClient;
  private indexer!: ObligationIndexer;
  private liquidator!: FlashLiquidator;

  private running = false;
  private tickInFlight = false;
  private wakeRequested = false;
  private inFlightExecutions = new Set<string>();
  private tickTimer: NodeJS.Timeout | null = null;
  private tickCount = 0;
  private timingsWindow: TickTimings[] = [];

  constructor(config?: Partial<BotConfig>) {
    this.config = { ...DEFAULT_BOT_CONFIG, ...config };
    this.racer = new RpcRacer(this.config.rpcUrls);
    this.prices = new PriceWatcher(this.config.hermesUrl, {
      triggerBps: this.config.priceTriggerBps,
    });
  }

  async start(): Promise<void> {
    logger.info('Starting liquidation bot', {
      tickMs: this.config.tickMs,
      dryRun: this.config.dryRun,
      rpcs: this.config.rpcUrls.length,
    });
    await this.racer.start();

    const marketId = process.env.SUILEND_LENDING_MARKET_ID;
    const marketType = process.env.SUILEND_LENDING_MARKET_TYPE;
    if (!marketId || !marketType) {
      throw new Error('SUILEND_LENDING_MARKET_ID / SUILEND_LENDING_MARKET_TYPE must be set');
    }
    this.suilend = await SuilendClient.initialize(marketId, marketType, this.racer.fastestClient());

    this.indexer = new ObligationIndexer({
      suilend: this.suilend,
      racer: this.racer,
      prices: this.prices,
      hotThreshold: this.config.hotThreshold,
      warmThreshold: this.config.warmThreshold,
    });

    this.liquidator = new FlashLiquidator({
      client: this.racer.fastestClient(),
      suilend: this.suilend,
    });
    await this.liquidator.initialize();

    // Initial crawl builds the index, then prices start streaming for
    // every reserve the market actually uses.
    await this.indexer.fullCrawl();
    await this.prices.start(this.indexer.priceFeedIds);

    // Oracle moves trigger an immediate evaluation instead of waiting for
    // the next scheduled tick.
    this.prices.onUpdate(() => this.requestWake());

    this.running = true;
    this.scheduleNextTick(0);

    // Slow path: periodic full recrawl to pick up new obligations and
    // demote positions that became healthy.
    const crawl = setInterval(() => {
      if (!this.running) return;
      this.indexer.fullCrawl().catch((e) => logger.error('Recrawl failed', { error: str(e) }));
    }, this.config.crawlIntervalMs);
    crawl.unref?.();
  }

  stop(): void {
    this.running = false;
    if (this.tickTimer) clearTimeout(this.tickTimer);
    this.prices.stop();
    this.racer.stop();
    logger.info('Liquidation bot stopped');
  }

  private requestWake(): void {
    if (!this.running) return;
    if (this.tickInFlight) {
      // Coalesce: run one more tick right after the current one.
      this.wakeRequested = true;
      return;
    }
    this.scheduleNextTick(0);
  }

  private scheduleNextTick(delayMs: number): void {
    if (!this.running) return;
    if (this.tickTimer) clearTimeout(this.tickTimer);
    this.tickTimer = setTimeout(() => {
      this.tick().catch((e) => logger.error('Tick crashed', { error: str(e) }));
    }, delayMs);
  }

  private async tick(): Promise<void> {
    if (this.tickInFlight) return;
    this.tickInFlight = true;
    const t0 = Date.now();
    const timings: TickTimings = {
      rescoreMs: 0,
      verifyMs: 0,
      executeMs: 0,
      totalMs: 0,
      candidates: 0,
      executed: 0,
    };

    try {
      // 1. Reprice + rescore (in-memory).
      const tRescore = Date.now();
      this.indexer.applyLivePrices();
      const candidates = this.indexer.rescoreWatchlist();
      timings.rescoreMs = Date.now() - tRescore;
      timings.candidates = candidates.length;

      if (candidates.length > 0) {
        // 2. Verify the top candidates on-chain before spending gas.
        const tVerify = Date.now();
        const top = candidates
          .filter((c) => !this.inFlightExecutions.has(c.id))
          .slice(0, this.config.maxVerifyPerTick);
        const verified = (await Promise.all(top.map((c) => this.indexer.verifyOnChain(c.id)))).filter(
          (v): v is IndexedObligation => v !== null
        );
        timings.verifyMs = Date.now() - tVerify;

        // 3. Plan and execute profitable liquidations (non-blocking).
        const tExec = Date.now();
        for (const candidate of verified) {
          if (this.inFlightExecutions.size >= this.config.maxConcurrentExecutions) break;
          const op = this.planOpportunity(candidate);
          if (!op) continue;
          if (op.estimatedNetProfitUsd < this.config.minProfitUsd) {
            logger.debug('Skipping unprofitable candidate', {
              obligation: op.obligationId,
              estimatedNetProfitUsd: op.estimatedNetProfitUsd,
            });
            continue;
          }
          timings.executed += 1;
          this.dispatchExecution(op);
        }
        timings.executeMs = Date.now() - tExec;
      }
    } finally {
      timings.totalMs = Date.now() - t0;
      this.recordTimings(timings);
      this.tickInFlight = false;
      const wake = this.wakeRequested;
      this.wakeRequested = false;
      // Self-correcting cadence: aim for tickMs between tick *starts*.
      this.scheduleNextTick(wake ? 0 : Math.max(0, this.config.tickMs - timings.totalMs));
    }
  }

  /** Convert a liquidatable obligation into a concrete repay/seize plan. */
  planOpportunity(candidate: IndexedObligation): LiquidationOpportunity | null {
    const parsed = candidate.parsed;
    if (!parsed || parsed.borrows.length === 0 || parsed.deposits.length === 0) return null;

    // Repay the largest debt, seize the largest collateral — maximizes the
    // amount closeable in one shot and keeps routing simple.
    const borrow = [...parsed.borrows].sort(
      (a, b) => b.borrowedAmountUsd.toNumber() - a.borrowedAmountUsd.toNumber()
    )[0];
    const deposit = [...parsed.deposits].sort(
      (a, b) => b.depositedAmountUsd.toNumber() - a.depositedAmountUsd.toNumber()
    )[0];

    const bonusBps = deposit.reserve.config.liquidationBonusBps;
    const borrowPrice = borrow.reserve.price.toNumber();
    if (borrowPrice <= 0) return null;

    // Close factor caps how much debt one call may repay; the seizable
    // collateral caps it from the other side (with a 2% safety margin so
    // the transaction cannot abort on a rounding edge).
    const maxRepayByCloseFactor =
      borrow.borrowedAmountUsd.toNumber() * (this.config.closeFactorPct / 100);
    const maxRepayByCollateral =
      (deposit.depositedAmountUsd.toNumber() / (1 + bonusBps / 10_000)) * 0.98;
    const repayValueUsd = Math.min(maxRepayByCloseFactor, maxRepayByCollateral);
    if (repayValueUsd <= 0) return null;

    const repayAmountBaseUnits = BigInt(
      Math.floor((repayValueUsd / borrowPrice) * 10 ** borrow.reserve.mintDecimals)
    );
    if (repayAmountBaseUnits <= 0n) return null;

    const expectedSeizeUsd = repayValueUsd * (1 + bonusBps / 10_000);
    const grossBps = bonusBps - this.config.flashLoanFeeBps - this.config.swapCostBps;
    const estimatedNetProfitUsd = (repayValueUsd * grossBps) / 10_000 - this.config.gasCostUsd;

    return {
      obligationId: candidate.id,
      raw: candidate.raw,
      repayCoinType: normalizeType(borrow.coinType),
      withdrawCoinType: normalizeType(deposit.coinType),
      repayAmountBaseUnits,
      repayValueUsd,
      expectedSeizeUsd,
      liquidationBonusBps: bonusBps,
      withdrawPriceUsd: deposit.reserve.price.toNumber(),
      withdrawDecimals: deposit.reserve.mintDecimals,
      riskRatio: candidate.riskRatio,
      estimatedNetProfitUsd,
    };
  }

  /** Execute without blocking the tick loop. */
  private dispatchExecution(op: LiquidationOpportunity): void {
    this.inFlightExecutions.add(op.obligationId);
    logger.info('Dispatching liquidation', {
      obligation: op.obligationId,
      repay: op.repayCoinType,
      seize: op.withdrawCoinType,
      repayValueUsd: op.repayValueUsd.toFixed(2),
      estimatedNetProfitUsd: op.estimatedNetProfitUsd.toFixed(2),
      dryRun: this.config.dryRun,
    });
    this.liquidator
      .execute(op, this.config.dryRun)
      .catch((e) => logger.error('Execution rejected', { error: str(e) }))
      .finally(() => {
        this.inFlightExecutions.delete(op.obligationId);
        // The position may still be partially liquidatable — re-evaluate now.
        this.requestWake();
      });
  }

  private recordTimings(t: TickTimings): void {
    this.tickCount += 1;
    this.timingsWindow.push(t);
    if (this.timingsWindow.length > 240) this.timingsWindow.shift();
    if (this.tickCount % 120 === 0) {
      const totals = this.timingsWindow.map((x) => x.totalMs).sort((a, b) => a - b);
      const pct = (p: number) => totals[Math.min(totals.length - 1, Math.floor(totals.length * p))];
      logger.info('Loop health', {
        tick: this.tickCount,
        p50Ms: pct(0.5),
        p95Ms: pct(0.95),
        overBudget: totals.filter((x) => x > this.config.tickMs).length,
        index: this.indexer.counts(),
        rpc: this.racer.stats(),
      });
    }
  }
}

function str(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export default LiquidationBot;
