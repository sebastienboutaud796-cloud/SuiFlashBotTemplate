/**
 * Fast Liquidation Bot Example
 *
 * Runs the low-latency Suilend liquidation bot with flash-loan funding
 * (Navi) and in-PTB collateral swaps (7k aggregator).
 *
 * SAFE BY DEFAULT: DRY_RUN=true builds and simulates liquidations but
 * never submits them. Set DRY_RUN=false only after you have watched the
 * simulations and understand the risk parameters.
 *
 * Required environment:
 *   SUILEND_LENDING_MARKET_ID / SUILEND_LENDING_MARKET_TYPE
 *   PRIVATE_KEY or SUI_MNEMONIC
 * Recommended:
 *   SUI_RPC_URLS  comma-separated list — reads are raced across them
 */
import 'dotenv/config';
import { LiquidationBot, DEFAULT_BOT_CONFIG } from '../liquidation';
import { Logger } from '../utils/logger';

const logger = Logger.getInstance('FastLiquidationBotExample');

function envNum(name: string, fallback: number): number {
  const v = process.env[name];
  return v !== undefined && v !== '' ? Number(v) : fallback;
}

async function main() {
  const rpcUrls = (process.env.SUI_RPC_URLS ?? process.env.SUI_RPC_URL ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const bot = new LiquidationBot({
    tickMs: envNum('TICK_MS', DEFAULT_BOT_CONFIG.tickMs),
    rpcUrls: rpcUrls.length > 0 ? rpcUrls : DEFAULT_BOT_CONFIG.rpcUrls,
    minProfitUsd: envNum('MIN_PROFIT_USD', DEFAULT_BOT_CONFIG.minProfitUsd),
    closeFactorPct: envNum('CLOSE_FACTOR_PCT', DEFAULT_BOT_CONFIG.closeFactorPct),
    flashLoanFeeBps: envNum('FLASH_FEE_BPS', DEFAULT_BOT_CONFIG.flashLoanFeeBps),
    swapCostBps: envNum('SWAP_COST_BPS', DEFAULT_BOT_CONFIG.swapCostBps),
    maxConcurrentExecutions: envNum('MAX_CONCURRENT_EXECUTIONS', 1),
    dryRun: process.env.DRY_RUN !== 'false',
  });

  await bot.start();
  logger.info('Bot is running. Press Ctrl+C to stop.');

  const shutdown = () => {
    bot.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) {
  main().catch((error) => {
    console.error('Fatal error:', error);
    process.exit(1);
  });
}

export { main };
