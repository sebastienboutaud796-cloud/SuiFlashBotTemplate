/**
 * Tests for the liquidation opportunity planner and type normalization.
 */
import BigNumber from 'bignumber.js';

// Factory-mock heavy SDKs so jest never loads their ESM-only dependencies.
jest.mock('@mysten/sui/client');
jest.mock('@mysten/sui/keypairs/ed25519');
jest.mock('@mysten/sui/cryptography', () => ({ decodeSuiPrivateKey: jest.fn() }));
jest.mock('@suilend/sdk', () => ({
  SuilendClient: { initialize: jest.fn(), getObligation: jest.fn() },
  parseObligation: jest.fn(),
  parseReserve: jest.fn(),
  fetchAllObligationsForMarketWithHandler: jest.fn()
}));
jest.mock('navi-sdk/dist/libs/PTB', () => ({
  flashloan: jest.fn(),
  repayFlashLoan: jest.fn()
}));
jest.mock('navi-sdk/dist/address', () => ({ pool: {} }));
jest.mock('@7kprotocol/sdk-ts', () => ({
  getQuote: jest.fn(),
  buildTx: jest.fn(),
  setSuiClient: jest.fn()
}));
jest.mock('../utils/logger', () => ({
  Logger: {
    getInstance: jest.fn().mockReturnValue({
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn()
    })
  }
}));

import { LiquidationBot } from '../liquidation/LiquidationBot';
import { normalizeType } from '../liquidation/FlashLiquidator';
import { IndexedObligation } from '../liquidation/types';

function makeCandidate(overrides?: {
  borrowedUsd?: number;
  depositedUsd?: number;
  bonusBps?: number;
}): IndexedObligation {
  const borrowedUsd = overrides?.borrowedUsd ?? 1000;
  const depositedUsd = overrides?.depositedUsd ?? 1100;
  const bonusBps = overrides?.bonusBps ?? 500; // 5%
  return {
    id: '0xobligation',
    raw: {} as any,
    parsed: {
      borrows: [
        {
          coinType: '0x2::sui::SUI',
          borrowedAmountUsd: new BigNumber(borrowedUsd),
          reserve: { price: new BigNumber(2), mintDecimals: 9 }
        }
      ],
      deposits: [
        {
          coinType: '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC',
          depositedAmountUsd: new BigNumber(depositedUsd),
          reserve: {
            price: new BigNumber(1),
            mintDecimals: 6,
            config: { liquidationBonusBps: bonusBps }
          }
        }
      ]
    } as any,
    riskRatio: 1.02,
    weightedBorrowsUsd: borrowedUsd,
    unhealthyBorrowValueUsd: borrowedUsd / 1.02,
    tier: 'HOT',
    lastScoredMs: Date.now()
  };
}

describe('LiquidationBot.planOpportunity', () => {
  const bot = new LiquidationBot({
    rpcUrls: ['http://localhost:9000'],
    closeFactorPct: 20,
    flashLoanFeeBps: 6,
    swapCostBps: 40,
    gasCostUsd: 0.15
  });

  test('caps repay at the close factor when collateral is ample', () => {
    const op = bot.planOpportunity(makeCandidate({ borrowedUsd: 1000, depositedUsd: 5000 }));
    expect(op).not.toBeNull();
    // 20% of $1000 debt = $200
    expect(op!.repayValueUsd).toBeCloseTo(200, 6);
    // Debt is priced at $2 with 9 decimals: $200 -> 100 SUI -> 1e11 base units
    expect(op!.repayAmountBaseUnits).toBe(100_000_000_000n);
    // Seize = repay * (1 + 5% bonus)
    expect(op!.expectedSeizeUsd).toBeCloseTo(210, 6);
  });

  test('caps repay at seizable collateral when collateral is thin', () => {
    const op = bot.planOpportunity(makeCandidate({ borrowedUsd: 1000, depositedUsd: 105 }));
    expect(op).not.toBeNull();
    // Collateral cap: 105 / 1.05 * 0.98 = 98 < close-factor cap of 200
    expect(op!.repayValueUsd).toBeCloseTo(98, 6);
  });

  test('estimates net profit from bonus minus costs', () => {
    const op = bot.planOpportunity(makeCandidate({ borrowedUsd: 1000, depositedUsd: 5000 }));
    // (500 - 6 - 40) bps of $200 = $9.08, minus $0.15 gas
    expect(op!.estimatedNetProfitUsd).toBeCloseTo(9.08 - 0.15, 6);
  });

  test('returns null when the obligation has no deposits', () => {
    const candidate = makeCandidate();
    (candidate.parsed as any).deposits = [];
    expect(bot.planOpportunity(candidate)).toBeNull();
  });
});

describe('normalizeType', () => {
  test('pads short addresses to 64 hex chars', () => {
    expect(normalizeType('0x2::sui::SUI')).toBe(
      '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI'
    );
  });

  test('leaves already-normalized types unchanged', () => {
    const t = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC';
    expect(normalizeType(t)).toBe(t);
  });
});
