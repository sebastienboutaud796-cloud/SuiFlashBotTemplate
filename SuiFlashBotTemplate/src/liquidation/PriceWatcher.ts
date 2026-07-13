/**
 * PriceWatcher — streams Pyth prices from Hermes so the bot reacts to a
 * price move immediately instead of waiting for the next poll of on-chain
 * state.
 *
 * Primary transport is Hermes' SSE stream; if the stream drops or cannot
 * be established the watcher falls back to fast polling and keeps trying
 * to re-establish the stream in the background.
 */
import fetch from 'node-fetch';
import { Logger } from '../utils/logger';
import { PriceUpdate } from './types';

const logger = Logger.getInstance('PriceWatcher');

type UpdateCallback = (updates: PriceUpdate[]) => void;

interface FeedState {
  price: number;
  publishTimeMs: number;
  /** Last price at which listeners were notified (for the bps trigger). */
  lastNotifiedPrice: number;
}

export class PriceWatcher {
  private hermesUrl: string;
  private pollMs: number;
  private triggerBps: number;
  private feedIds: string[] = [];
  private state = new Map<string, FeedState>();
  private callbacks: UpdateCallback[] = [];
  private pollTimer: NodeJS.Timeout | null = null;
  private streamAbort: AbortController | null = null;
  private running = false;

  constructor(hermesUrl: string, opts?: { pollMs?: number; triggerBps?: number }) {
    this.hermesUrl = hermesUrl.replace(/\/$/, '');
    this.pollMs = opts?.pollMs ?? 250;
    this.triggerBps = opts?.triggerBps ?? 5;
  }

  /** Latest normalized price for a feed id (hex, no 0x prefix). */
  getPrice(feedId: string): number | undefined {
    return this.state.get(normalizeFeedId(feedId))?.price;
  }

  /** Age of the latest update for a feed, in ms. */
  getStalenessMs(feedId: string): number | undefined {
    const s = this.state.get(normalizeFeedId(feedId));
    return s ? Date.now() - s.publishTimeMs : undefined;
  }

  onUpdate(cb: UpdateCallback): void {
    this.callbacks.push(cb);
  }

  async start(feedIds: string[]): Promise<void> {
    this.feedIds = [...new Set(feedIds.map(normalizeFeedId))];
    this.running = true;
    if (this.feedIds.length === 0) {
      logger.warn('PriceWatcher started with no feed ids');
      return;
    }
    // Seed the map with one poll so consumers have prices immediately.
    await this.pollOnce().catch((e) =>
      logger.warn('Initial price poll failed', { error: msg(e) })
    );
    this.openStream();
    // Polling stays on as a low-frequency safety net while the stream is
    // healthy (staleness detection), and as the primary source if it isn't.
    this.pollTimer = setInterval(() => {
      this.pollOnce().catch(() => undefined);
    }, this.pollMs * 8);
    this.pollTimer.unref?.();
  }

  stop(): void {
    this.running = false;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.streamAbort?.abort();
    this.streamAbort = null;
  }

  private idsQuery(): string {
    return this.feedIds.map((id) => `ids[]=0x${id}`).join('&');
  }

  private async pollOnce(): Promise<void> {
    const url = `${this.hermesUrl}/v2/updates/price/latest?${this.idsQuery()}&parsed=true`;
    const res = await fetch(url, { timeout: 2_000 } as any);
    if (!res.ok) throw new Error(`Hermes poll HTTP ${res.status}`);
    const body: any = await res.json();
    this.ingest(body?.parsed ?? []);
  }

  /** Server-sent-events stream; reconnects with backoff while running. */
  private openStream(attempt = 0): void {
    if (!this.running) return;
    const url = `${this.hermesUrl}/v2/updates/price/stream?${this.idsQuery()}&parsed=true`;
    const abort = new AbortController();
    this.streamAbort = abort;

    fetch(url, { signal: abort.signal as any })
      .then((res) => {
        if (!res.ok || !res.body) throw new Error(`Hermes stream HTTP ${res.status}`);
        logger.info('Pyth Hermes stream connected', { feeds: this.feedIds.length });
        let buffer = '';
        res.body.on('data', (chunk: Buffer) => {
          buffer += chunk.toString('utf8');
          let idx: number;
          // SSE messages are separated by a blank line.
          while ((idx = buffer.indexOf('\n\n')) >= 0) {
            const message = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            for (const line of message.split('\n')) {
              if (!line.startsWith('data:')) continue;
              try {
                const payload = JSON.parse(line.slice(5).trim());
                this.ingest(payload?.parsed ?? []);
              } catch {
                /* ignore malformed keep-alives */
              }
            }
          }
        });
        return new Promise<void>((resolve, reject) => {
          res.body.on('end', () => resolve());
          res.body.on('error', (e: Error) => reject(e));
        });
      })
      .catch((e) => {
        if (!this.running) return;
        logger.warn('Hermes stream dropped, reconnecting', { error: msg(e), attempt });
      })
      .finally(() => {
        if (!this.running) return;
        const backoff = Math.min(500 * 2 ** attempt, 10_000);
        setTimeout(() => this.openStream(attempt + 1), backoff).unref?.();
      });
  }

  /** Normalize Hermes' parsed price entries and fan out threshold-crossing moves. */
  private ingest(parsed: any[]): void {
    const notify: PriceUpdate[] = [];
    for (const entry of parsed) {
      const feedId = normalizeFeedId(String(entry?.id ?? ''));
      const p = entry?.price;
      if (!feedId || !p) continue;
      const price = Number(p.price) * 10 ** Number(p.expo);
      const publishTimeMs = Number(p.publish_time) * 1000;
      if (!isFinite(price) || price <= 0) continue;

      const prev = this.state.get(feedId);
      if (prev && publishTimeMs < prev.publishTimeMs) continue; // stale
      const lastNotifiedPrice = prev?.lastNotifiedPrice ?? price;
      this.state.set(feedId, { price, publishTimeMs, lastNotifiedPrice });

      const moveBps = Math.abs((price - lastNotifiedPrice) / lastNotifiedPrice) * 10_000;
      if (!prev || moveBps >= this.triggerBps) {
        this.state.get(feedId)!.lastNotifiedPrice = price;
        notify.push({ feedId, price, publishTimeMs });
      }
    }
    if (notify.length > 0) {
      for (const cb of this.callbacks) {
        try {
          cb(notify);
        } catch (e) {
          logger.error('Price update callback threw', { error: msg(e) });
        }
      }
    }
  }
}

export function normalizeFeedId(id: string): string {
  return id.toLowerCase().replace(/^0x/, '');
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export default PriceWatcher;
