/**
 * Shared types for the low-latency liquidation module.
 */
import type { Obligation } from '@suilend/sdk/_generated/suilend/obligation/structs';
import type { ParsedObligation } from '@suilend/sdk';

/**
 * Watch tiers control how often an obligation is re-evaluated.
 * - HOT:  close to the liquidation threshold; rescored every tick and
 *         verified on-chain before execution.
 * - WARM: at risk but not imminent; rescored in memory every tick.
 * - COLD: healthy; only revisited on the next full crawl.
 */
export type WatchTier = 'HOT' | 'WARM' | 'COLD';

export interface IndexedObligation {
  id: string;
  /** Raw BCS-decoded obligation, kept so it can be re-parsed against fresh prices. */
  raw: Obligation<string>;
  /** Latest parse against the freshest reserve/price data. */
  parsed: ParsedObligation | null;
  /** weightedBorrowsUsd / unhealthyBorrowValueUsd. Liquidatable when >= 1. */
  riskRatio: number;
  weightedBorrowsUsd: number;
  unhealthyBorrowValueUsd: number;
  tier: WatchTier;
  lastScoredMs: number;
}

/** A concrete, executable liquidation plan for one obligation. */
export interface LiquidationOpportunity {
  obligationId: string;
  raw: Obligation<string>;
  /** Debt asset that will be repaid (flash-borrowed). */
  repayCoinType: string;
  /** Collateral asset that will be seized. */
  withdrawCoinType: string;
  /** Repay amount in base units of the debt asset. */
  repayAmountBaseUnits: bigint;
  /** USD value of the repay amount. */
  repayValueUsd: number;
  /** Estimated USD value of collateral received (repay value * (1 + bonus)). */
  expectedSeizeUsd: number;
  /** Liquidation bonus of the withdraw reserve, in bps. */
  liquidationBonusBps: number;
  /** USD price of the withdraw (collateral) asset at planning time. */
  withdrawPriceUsd: number;
  /** Decimals of the withdraw (collateral) asset. */
  withdrawDecimals: number;
  riskRatio: number;
  /** Estimated net profit after flash-loan fee, swap costs and gas. */
  estimatedNetProfitUsd: number;
}

export interface ExecutionResult {
  ok: boolean;
  digest?: string;
  dryRun: boolean;
  error?: string;
  timings: {
    buildMs: number;
    quoteMs: number;
    signMs: number;
    submitMs: number;
    totalMs: number;
  };
}

/** Per-tick phase timings, used for latency budgeting/telemetry. */
export interface TickTimings {
  rescoreMs: number;
  verifyMs: number;
  executeMs: number;
  totalMs: number;
  candidates: number;
  executed: number;
}

export interface PriceUpdate {
  feedId: string;
  price: number;
  publishTimeMs: number;
}

export interface BotConfig {
  /** Target loop cadence in ms. Default 500. */
  tickMs: number;
  /** RPC endpoints; reads are raced across the fastest two. */
  rpcUrls: string[];
  /** Full obligation crawl interval (slow path). Default 5 minutes. */
  crawlIntervalMs: number;
  /** riskRatio >= hotThreshold => HOT tier. */
  hotThreshold: number;
  /** riskRatio >= warmThreshold => WARM tier. */
  warmThreshold: number;
  /** Max obligations verified on-chain per tick (the top candidates). */
  maxVerifyPerTick: number;
  /** Max concurrent liquidation submissions. */
  maxConcurrentExecutions: number;
  /** Minimum estimated net profit (USD) to execute. */
  minProfitUsd: number;
  /** Fraction of the debt that may be repaid in one liquidation (protocol close factor). */
  closeFactorPct: number;
  /** Flash-loan fee in bps (Navi flash loans). */
  flashLoanFeeBps: number;
  /** Buffer for swap slippage + price staleness, in bps. */
  swapCostBps: number;
  /** Estimated gas per liquidation, in USD. */
  gasCostUsd: number;
  /** Pyth Hermes endpoint. */
  hermesUrl: string;
  /** Minimum price move (bps) that triggers an out-of-band evaluation. */
  priceTriggerBps: number;
  /** Build+simulate but never submit. */
  dryRun: boolean;
}

export const DEFAULT_BOT_CONFIG: BotConfig = {
  tickMs: 500,
  rpcUrls: ['https://fullnode.mainnet.sui.io:443'],
  crawlIntervalMs: 5 * 60 * 1000,
  hotThreshold: 0.97,
  warmThreshold: 0.85,
  maxVerifyPerTick: 3,
  maxConcurrentExecutions: 1,
  minProfitUsd: 1,
  closeFactorPct: 20,
  flashLoanFeeBps: 6,
  swapCostBps: 40,
  gasCostUsd: 0.15,
  hermesUrl: 'https://hermes.pyth.network',
  priceTriggerBps: 5,
  dryRun: true,
};
