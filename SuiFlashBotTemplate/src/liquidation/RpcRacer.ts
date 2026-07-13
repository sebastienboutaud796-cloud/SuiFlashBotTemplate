/**
 * RpcRacer — multi-endpoint Sui RPC pool tuned for latency.
 *
 * Reads are raced across the two lowest-latency healthy endpoints and the
 * first response wins (Promise.any). Writes go to the single fastest
 * endpoint. Endpoint latency is tracked with an exponentially weighted
 * moving average so the pool adapts if an endpoint degrades mid-session.
 */
import { SuiClient } from '@mysten/sui/client';
import { Logger } from '../utils/logger';

const logger = Logger.getInstance('RpcRacer');

interface Endpoint {
  url: string;
  client: SuiClient;
  /** EWMA of observed request latency in ms. */
  ewmaMs: number;
  /** Consecutive failures; endpoint is skipped while > maxFailures. */
  failures: number;
}

const EWMA_ALPHA = 0.3;
const MAX_FAILURES = 3;
const PROBE_INTERVAL_MS = 30_000;

export class RpcRacer {
  private endpoints: Endpoint[] = [];
  private probeTimer: NodeJS.Timeout | null = null;

  constructor(urls: string[]) {
    const unique = [...new Set(urls)].filter(Boolean);
    if (unique.length === 0) {
      throw new Error('RpcRacer requires at least one RPC URL');
    }
    this.endpoints = unique.map((url) => ({
      url,
      client: new SuiClient({ url }),
      ewmaMs: 250, // optimistic prior; corrected by the first probe
      failures: 0,
    }));
  }

  /** Measure initial latencies and start the background health probe. */
  async start(): Promise<void> {
    await this.probe();
    this.probeTimer = setInterval(() => {
      this.probe().catch((e) =>
        logger.warn('RPC probe failed', { error: e instanceof Error ? e.message : String(e) })
      );
    }, PROBE_INTERVAL_MS);
    // Don't hold the process open just for probes.
    this.probeTimer.unref?.();
  }

  stop(): void {
    if (this.probeTimer) clearInterval(this.probeTimer);
    this.probeTimer = null;
  }

  private healthy(): Endpoint[] {
    const ok = this.endpoints.filter((e) => e.failures <= MAX_FAILURES);
    // If everything looks dead, retry all rather than none.
    return ok.length > 0 ? ok : this.endpoints;
  }

  private ranked(): Endpoint[] {
    return [...this.healthy()].sort((a, b) => a.ewmaMs - b.ewmaMs);
  }

  /** The lowest-latency client, for transaction submission. */
  fastestClient(): SuiClient {
    return this.ranked()[0].client;
  }

  /** Snapshot of endpoint latencies, for telemetry. */
  stats(): Array<{ url: string; ewmaMs: number; failures: number }> {
    return this.endpoints.map(({ url, ewmaMs, failures }) => ({
      url,
      ewmaMs: Math.round(ewmaMs),
      failures,
    }));
  }

  private record(ep: Endpoint, ms: number, ok: boolean): void {
    if (ok) {
      ep.ewmaMs = EWMA_ALPHA * ms + (1 - EWMA_ALPHA) * ep.ewmaMs;
      ep.failures = 0;
    } else {
      ep.failures += 1;
      // Penalise so the racer deprioritises flaky endpoints.
      ep.ewmaMs = Math.min(ep.ewmaMs * 1.5 + 100, 10_000);
    }
  }

  /**
   * Run a read against the two fastest endpoints; first success wins.
   * Falls back to the full pool if the race fails everywhere.
   */
  async read<T>(fn: (client: SuiClient) => Promise<T>): Promise<T> {
    const racers = this.ranked().slice(0, 2);
    const attempt = (ep: Endpoint): Promise<T> => {
      const t0 = Date.now();
      return fn(ep.client).then(
        (res) => {
          this.record(ep, Date.now() - t0, true);
          return res;
        },
        (err) => {
          this.record(ep, Date.now() - t0, false);
          throw err;
        }
      );
    };
    try {
      return await Promise.any(racers.map(attempt));
    } catch {
      // Both racers failed — try remaining endpoints sequentially.
      const rest = this.ranked().slice(2);
      for (const ep of rest) {
        try {
          return await attempt(ep);
        } catch {
          /* try next */
        }
      }
      throw new Error('All RPC endpoints failed for read');
    }
  }

  private async probe(): Promise<void> {
    await Promise.all(
      this.endpoints.map(async (ep) => {
        const t0 = Date.now();
        try {
          await ep.client.getLatestCheckpointSequenceNumber();
          this.record(ep, Date.now() - t0, true);
        } catch {
          this.record(ep, Date.now() - t0, false);
        }
      })
    );
    logger.debug('RPC latencies', { endpoints: this.stats() });
  }
}

export default RpcRacer;
