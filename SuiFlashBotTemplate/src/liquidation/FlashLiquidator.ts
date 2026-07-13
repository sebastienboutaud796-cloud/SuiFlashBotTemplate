/**
 * FlashLiquidator — builds and submits an atomic, capital-free liquidation
 * as a single Sui programmable transaction block (PTB):
 *
 *   1. Flash-borrow the debt asset from a Navi pool (no collateral needed)
 *   2. suilend::liquidate_and_redeem — repay the underwater debt, seize
 *      the collateral at the liquidation bonus
 *   3. Swap the seized collateral back to the debt asset via the 7k
 *      aggregator (composed into the same PTB with `extendTx`)
 *   4. Repay the flash loan; the leftover balance is profit and is
 *      transferred to the bot's address
 *
 * Everything either succeeds atomically or aborts — the bot can never be
 * left holding unhedged collateral or an unrepaid loan.
 *
 * Latency notes: the keypair, Navi pool configs, and reserve indices are
 * resolved once at init; per-execution work is quote + build + sign +
 * submit. Gas coins are managed in a small pool so consecutive
 * liquidations never contend for the same gas object (object
 * equivocation would lock the coin for the rest of the epoch).
 */
import { SuiClient, SuiObjectRef } from '@mysten/sui/client';
import { Transaction } from '@mysten/sui/transactions';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { decodeSuiPrivateKey } from '@mysten/sui/cryptography';
import { SuilendClient } from '@suilend/sdk';
import { flashloan, repayFlashLoan } from 'navi-sdk/dist/libs/PTB';
import { pool as naviPools } from 'navi-sdk/dist/address';
import type { PoolConfig } from 'navi-sdk/dist/types';
import { getQuote, buildTx, setSuiClient } from '@7kprotocol/sdk-ts';
import { Logger } from '../utils/logger';
import { ExecutionResult, LiquidationOpportunity } from './types';

const logger = Logger.getInstance('FlashLiquidator');

/** Rotating pool of SUI gas coins so parallel submissions never equivocate. */
class GasStation {
  private available: SuiObjectRef[] = [];
  private inFlight = new Set<string>();

  constructor(private client: SuiClient, private owner: string) {}

  async refill(min = 2): Promise<void> {
    const coins = await this.client.getCoins({ owner: this.owner, coinType: '0x2::sui::SUI' });
    this.available = coins.data
      .filter((c) => BigInt(c.balance) >= 100_000_000n) // >= 0.1 SUI
      .map((c) => ({ objectId: c.coinObjectId, version: c.version, digest: c.digest }));
    if (this.available.length < min) {
      logger.warn(
        `Only ${this.available.length} usable gas coin(s). Split your SUI into several coins ` +
          'to allow concurrent liquidations without equivocation.'
      );
    }
  }

  acquire(): SuiObjectRef | null {
    const ref = this.available.find((r) => !this.inFlight.has(r.objectId));
    if (!ref) return null;
    this.inFlight.add(ref.objectId);
    return ref;
  }

  /** Release a coin, updating its ref from execution effects when available. */
  release(ref: SuiObjectRef, mutated?: SuiObjectRef): void {
    this.inFlight.delete(ref.objectId);
    if (mutated) {
      const i = this.available.findIndex((r) => r.objectId === ref.objectId);
      if (i >= 0) this.available[i] = mutated;
    }
  }
}

export class FlashLiquidator {
  private client: SuiClient;
  private suilend: SuilendClient;
  private keypair: Ed25519Keypair;
  private address: string;
  private gas: GasStation;
  /** Navi flash-loan pools keyed by normalized coin type. */
  private naviPoolByType = new Map<string, PoolConfig>();
  /** Coin type used to bridge when the debt asset has no Navi pool. */
  private bridgeCoinType: string;
  private gasBudget: number;
  private slippage: number;

  constructor(params: {
    client: SuiClient;
    suilend: SuilendClient;
    gasBudget?: number;
    slippagePct?: number;
    bridgeCoinType?: string;
  }) {
    this.client = params.client;
    this.suilend = params.suilend;
    this.keypair = FlashLiquidator.keypairFromEnv();
    this.address = this.keypair.toSuiAddress();
    this.gas = new GasStation(this.client, this.address);
    this.gasBudget = params.gasBudget ?? Number(process.env.GAS_BUDGET ?? 100_000_000);
    this.slippage = (params.slippagePct ?? 1) / 100;
    // Default bridge: native USDC (Navi nUSDC pool), deepest flash liquidity.
    this.bridgeCoinType =
      params.bridgeCoinType ?? normalizeType(naviPools.nUSDC?.type ?? '0x2::sui::SUI');

    for (const cfg of Object.values(naviPools)) {
      if (cfg?.poolId && cfg?.type) this.naviPoolByType.set(normalizeType(cfg.type), cfg);
    }
    // 7k SDK issues its own reads while routing; give it our client.
    setSuiClient(this.client as any);
  }

  static keypairFromEnv(): Ed25519Keypair {
    const pk = process.env.PRIVATE_KEY;
    if (pk?.startsWith('suiprivkey')) {
      const { secretKey } = decodeSuiPrivateKey(pk);
      return Ed25519Keypair.fromSecretKey(secretKey);
    }
    if (pk && /^[0-9a-fA-F]{64}$/.test(pk)) {
      return Ed25519Keypair.fromSecretKey(Uint8Array.from(Buffer.from(pk, 'hex')));
    }
    const mnemonic = process.env.SUI_MNEMONIC ?? (pk?.includes(' ') ? pk : undefined);
    if (mnemonic) return Ed25519Keypair.deriveKeypair(mnemonic);
    throw new Error('Set PRIVATE_KEY (suiprivkey/hex) or SUI_MNEMONIC in the environment');
  }

  get sender(): string {
    return this.address;
  }

  async initialize(): Promise<void> {
    await this.gas.refill();
    logger.info('FlashLiquidator ready', {
      sender: this.address,
      naviFlashPools: this.naviPoolByType.size,
      bridge: this.bridgeCoinType,
    });
  }

  private naviPoolFor(coinType: string): PoolConfig | undefined {
    return this.naviPoolByType.get(normalizeType(coinType));
  }

  /**
   * Build the full liquidation PTB. Returns the transaction plus the quote
   * latency (7k routing is the only network call in the build).
   */
  async buildTransaction(op: LiquidationOpportunity): Promise<{ tx: Transaction; quoteMs: number }> {
    const repayType = normalizeType(op.repayCoinType);
    const withdrawType = normalizeType(op.withdrawCoinType);
    let quoteMs = 0;

    let tx = new Transaction();
    tx.setSender(this.address);

    // ---- 1. Flash-borrow the debt asset (or the bridge asset) ----
    const directPool = this.naviPoolFor(repayType);
    const flashPool = directPool ?? this.naviPoolFor(this.bridgeCoinType);
    if (!flashPool) {
      throw new Error(`No Navi flash pool for ${repayType} or bridge ${this.bridgeCoinType}`);
    }
    // Direct path: borrow exactly the repay amount. Bridge path: borrow
    // enough bridge asset to buy the repay amount, padded by slippage.
    let borrowAmount: bigint;
    let repayCoin: any;
    let flashReceipt: any;

    if (directPool) {
      borrowAmount = op.repayAmountBaseUnits;
      const [balance, receipt] = await flashloan(tx as any, directPool, Number(borrowAmount));
      flashReceipt = receipt;
      repayCoin = tx.moveCall({
        target: '0x2::coin::from_balance',
        typeArguments: [repayType],
        arguments: [balance as any],
      });
    } else {
      // Bridge path: flash-borrow USDC, swap USDC -> debt asset in-PTB.
      const t0 = Date.now();
      const bridgeQuote = await getQuote({
        tokenIn: normalizeType(flashPool.type),
        tokenOut: repayType,
        amountIn: op.repayAmountBaseUnits.toString(), // sizing pass
      });
      // How much bridge asset buys `repayAmount` of debt, padded for slippage.
      const outPerIn = Number(bridgeQuote.returnAmount) / Number(op.repayAmountBaseUnits);
      borrowAmount = BigInt(
        Math.ceil((Number(op.repayAmountBaseUnits) / Math.max(outPerIn, 1e-12)) * (1 + this.slippage))
      );
      const [balance, receipt] = await flashloan(tx as any, flashPool, Number(borrowAmount));
      flashReceipt = receipt;
      const bridgeCoin = tx.moveCall({
        target: '0x2::coin::from_balance',
        typeArguments: [normalizeType(flashPool.type)],
        arguments: [balance as any],
      });
      const quote = await getQuote({
        tokenIn: normalizeType(flashPool.type),
        tokenOut: repayType,
        amountIn: borrowAmount.toString(),
      });
      quoteMs += Date.now() - t0;
      const built = await buildTx({
        quoteResponse: quote,
        accountAddress: this.address,
        slippage: this.slippage,
        commission: { partner: this.address, commissionBps: 0 },
        extendTx: { tx, coinIn: bridgeCoin },
      });
      tx = built.tx;
      repayCoin = built.coinOut;
    }

    // ---- 2. Liquidate and redeem the seized collateral ----
    // liquidate() takes &mut Coin — any unused repay amount stays in repayCoin.
    const seizedCollateral = await this.suilend.liquidateAndRedeem(
      tx,
      op.raw,
      repayType,
      withdrawType,
      repayCoin
    );

    // ---- 3. Swap seized collateral back to the flash-borrowed asset ----
    const flashType = normalizeType(flashPool.type);
    let repaymentCoin: any;
    if (withdrawType === flashType) {
      repaymentCoin = seizedCollateral;
    } else {
      const t1 = Date.now();
      // Quote sized to the expected seizure; buildTx consumes the whole
      // coinIn object at execution time, the quote only fixes the route.
      const expectedSeizeBaseUnits = BigInt(
        Math.max(
          1,
          Math.floor(
            (op.expectedSeizeUsd / Math.max(op.withdrawPriceUsd, 1e-12)) *
              10 ** op.withdrawDecimals
          )
        )
      );
      const quote = await getQuote({
        tokenIn: withdrawType,
        tokenOut: flashType,
        amountIn: expectedSeizeBaseUnits.toString(),
      });
      quoteMs += Date.now() - t1;
      const built = await buildTx({
        quoteResponse: quote,
        accountAddress: this.address,
        slippage: this.slippage,
        commission: { partner: this.address, commissionBps: 0 },
        extendTx: { tx, coinIn: seizedCollateral as any },
      });
      tx = built.tx;
      repaymentCoin = built.coinOut;
    }

    // liquidate() takes the repay coin by &mut, so any unused amount is
    // still sitting in repayCoin. Direct path: same asset as the flash
    // loan, fold it into the repayment. Bridge path: it's the debt asset,
    // which can't repay a bridge-asset loan — send it to the sender.
    if (directPool) {
      tx.mergeCoins(repaymentCoin, [repayCoin]);
    } else {
      tx.transferObjects([repayCoin], tx.pure.address(this.address));
    }

    // ---- 4. Repay the flash loan; leftover balance is profit ----
    const repaymentBalance = tx.moveCall({
      target: '0x2::coin::into_balance',
      typeArguments: [flashType],
      arguments: [repaymentCoin],
    });
    const [profitBalance] = await repayFlashLoan(tx as any, flashPool, flashReceipt, repaymentBalance);
    const profitCoin = tx.moveCall({
      target: '0x2::coin::from_balance',
      typeArguments: [flashType],
      arguments: [profitBalance as any],
    });
    tx.transferObjects([profitCoin], tx.pure.address(this.address));

    tx.setGasBudget(this.gasBudget);
    return { tx, quoteMs };
  }

  /** Build, (dry-)run, and time a liquidation. */
  async execute(op: LiquidationOpportunity, dryRun: boolean): Promise<ExecutionResult> {
    const tTotal = Date.now();
    const timings = { buildMs: 0, quoteMs: 0, signMs: 0, submitMs: 0, totalMs: 0 };
    try {
      const tBuild = Date.now();
      const { tx, quoteMs } = await this.buildTransaction(op);
      timings.quoteMs = quoteMs;

      const gasRef = this.gas.acquire();
      if (gasRef) tx.setGasPayment([gasRef]);
      let mutatedGas: SuiObjectRef | undefined;

      try {
        const bytes = await tx.build({ client: this.client });
        timings.buildMs = Date.now() - tBuild - quoteMs;

        if (dryRun) {
          const tSubmit = Date.now();
          const sim = await this.client.dryRunTransactionBlock({ transactionBlock: bytes });
          timings.submitMs = Date.now() - tSubmit;
          timings.totalMs = Date.now() - tTotal;
          const status = sim.effects.status.status;
          logger.info('Dry run complete', {
            obligation: op.obligationId,
            status,
            error: sim.effects.status.error,
            timings,
          });
          return { ok: status === 'success', dryRun: true, error: sim.effects.status.error, timings };
        }

        const tSign = Date.now();
        const { signature } = await this.keypair.signTransaction(bytes);
        timings.signMs = Date.now() - tSign;

        const tSubmit = Date.now();
        const res = await this.client.executeTransactionBlock({
          transactionBlock: bytes,
          signature,
          options: { showEffects: true },
        });
        timings.submitMs = Date.now() - tSubmit;
        timings.totalMs = Date.now() - tTotal;

        const ok = res.effects?.status?.status === 'success';
        mutatedGas = res.effects?.gasObject?.reference as SuiObjectRef | undefined;
        (ok ? logger.info : logger.warn).call(logger, 'Liquidation submitted', {
          obligation: op.obligationId,
          digest: res.digest,
          status: res.effects?.status?.status,
          error: res.effects?.status?.error,
          timings,
        });
        return { ok, digest: res.digest, dryRun: false, error: res.effects?.status?.error, timings };
      } finally {
        if (gasRef) this.gas.release(gasRef, mutatedGas);
      }
    } catch (e) {
      timings.totalMs = Date.now() - tTotal;
      const error = e instanceof Error ? e.message : String(e);
      logger.error('Liquidation failed', { obligation: op.obligationId, error, timings });
      return { ok: false, dryRun, error, timings };
    }
  }
}

/** Sui type tags compare with fully-padded addresses; normalize for map keys. */
export function normalizeType(t: string): string {
  const [addr, ...rest] = t.split('::');
  if (!addr?.startsWith('0x')) return t;
  return [`0x${addr.slice(2).padStart(64, '0')}`, ...rest].join('::');
}

export default FlashLiquidator;
