# Optimized Flash-Loan Liquidation Bot

This document explains the `src/liquidation/` module: an optimized Suilend
liquidation bot that funds every liquidation with a Navi flash loan and swaps
seized collateral back through the 7k aggregator — all inside one atomic
programmable transaction block (PTB). It also covers the latency design that
targets a ~500ms evaluation loop, and an honest analysis of where liquidation
competition is lower.

## Architecture

```
                 ┌──────────────────────────────────────────────┐
   Pyth Hermes   │                LiquidationBot                │
   (SSE stream) ─┤ price move → immediate out-of-band tick      │
                 │ otherwise: self-correcting 500ms tick        │
                 └───────┬──────────────┬──────────────┬────────┘
                         │              │              │
                 ObligationIndexer   RpcRacer     FlashLiquidator
                 HOT/WARM/COLD tiers multi-RPC,   1 PTB: flash borrow →
                 in-memory rescoring race reads,  liquidate → redeem →
                 (no RPC on hot path) EWMA route  swap → repay → profit
```

| Component | File | Job |
|---|---|---|
| `LiquidationBot` | `LiquidationBot.ts` | 500ms tick loop, phase budgets, opportunity planning, dispatch |
| `ObligationIndexer` | `ObligationIndexer.ts` | Tiered index of every obligation; in-memory repricing |
| `PriceWatcher` | `PriceWatcher.ts` | Pyth Hermes SSE stream + polling fallback; move-triggered wakeups |
| `RpcRacer` | `RpcRacer.ts` | Races reads across the 2 fastest endpoints; EWMA latency routing |
| `FlashLiquidator` | `FlashLiquidator.ts` | Builds/submits the atomic flash-loan liquidation PTB; gas coin pool |

## Why liquidations are won or lost on latency

A liquidation becomes possible the instant an oracle price update pushes an
obligation's weighted borrow value above its liquidation threshold. Every
liquidator sees the same positions, so the first valid transaction wins the
entire bonus and everyone else's transaction aborts (wasting gas). Three
latencies matter, in order:

1. **Detection latency** — how long after the price moves you *know* a
   position is liquidatable. This is the one you control most.
2. **Construction latency** — quote, build, sign.
3. **Confirmation latency** — network consensus. On Sui this is ~500ms
   checkpoint cadence; you cannot buy your way below it.

## How the 500ms loop is achieved

The naive design — "poll all obligations over RPC every N seconds" — spends
seconds per scan and always loses. This module splits the work by frequency:

| Path | Cadence | Cost | What it does |
|---|---|---|---|
| Full crawl | every 5 min | seconds | fetch *all* obligations, rebuild HOT/WARM/COLD tiers |
| Tick | every ~500ms | <50ms CPU | re-parse HOT+WARM against streamed Pyth prices, in memory |
| Price trigger | on oracle move | immediate | Hermes stream push → out-of-band tick (no waiting) |
| Verify | per candidate | ~1 RPC RTT | top-3 candidates re-fetched on-chain, raced across endpoints |
| Execute | per opportunity | async | fire-and-track; never blocks the next tick |

Key decisions:

- **No RPC on the hot path.** The tick re-parses cached obligations against a
  reserve map whose prices are patched from the Pyth stream. Suilend's own
  `parseObligation` recomputes `weightedBorrowsUsd` vs `unhealthyBorrowValueUsd`
  from those prices, so scoring is exact protocol math, just computed locally
  before the oracle update even lands on-chain.
- **React to prices, not ticks.** Liquidations are *created* by price moves.
  The Hermes SSE stream delivers the same update the on-chain oracle will
  receive, typically hundreds of ms before the on-chain refresh. A ≥5bps move
  triggers an immediate evaluation.
- **Race your reads.** Public RPC latency is volatile. Verification reads go
  to the two lowest-EWMA endpoints simultaneously; first answer wins. Set
  `SUI_RPC_URLS` to 2–4 endpoints (ideally one dedicated/paid node).
- **Verify before you spend.** The top candidates are re-fetched on-chain
  before submission so a stale index can't burn gas on already-taken
  liquidations.
- **Pre-resolved execution.** Keypair, Navi pool configs, reserve indices and
  gas coins are resolved at startup. Per-execution network work is one 7k
  quote plus build/sign/submit.
- **Gas coin pool.** Concurrent submissions each use their own gas coin —
  reusing one coin across parallel transactions (equivocation) locks it until
  the epoch ends. Keep several 0.1+ SUI coins in the wallet.

Realistic budget for one reaction: detection ≈0–500ms (price-triggered: ~0),
rescore <30ms, verify ~100–200ms (raced), quote+build ~150–400ms (the 7k quote
dominates), sign <10ms, submit+finality ~500ms. **You control everything
before "submit"; consensus and competitors you do not.** A 500ms loop is
achievable; a guaranteed 500ms end-to-end liquidation is not a promise anyone
can honestly make.

## The atomic PTB

```
flash_loan (Navi, debt asset)            ← no capital required
  └→ coin::from_balance
      └→ suilend::liquidate_and_redeem   ← repay debt, seize collateral + bonus
          └→ 7k swap: collateral → debt  ← composed via extendTx/coinIn
              └→ flash_repay (Navi)      ← leftover balance = profit
                  └→ transfer profit to sender
```

If any step fails — someone beat you, the swap route moved, the bonus didn't
cover fees — the whole transaction aborts and you lose only gas. If the debt
asset has no Navi flash pool, the executor flash-borrows USDC and bridges
through an extra 7k swap automatically.

Profitability gate per candidate:

```
net ≈ repayValue × (bonusBps − flashFeeBps − swapCostBps)/10⁴ − gasUsd
```

with `bonusBps` from the collateral reserve's config, `flashFeeBps` ≈ 6 for
Navi, `swapCostBps` a configurable buffer (default 40). Candidates below
`MIN_PROFIT_USD` are skipped.

## Running it

```bash
# .env
SUILEND_LENDING_MARKET_ID=0x84030d26d85eaa7035084a057f2f11f701b7e2e4eda87551becbde7d508b7c7c
SUILEND_LENDING_MARKET_TYPE=0xf95b06141ed4a174f239417323bde3f209b972f5930d8521ea38a52aff3a6ddf::suilend::MAIN_POOL
PRIVATE_KEY=suiprivkey...            # or SUI_MNEMONIC
SUI_RPC_URLS=https://fullnode.mainnet.sui.io:443,https://sui-mainnet-endpoint.example.com
DRY_RUN=true                         # simulate only (default)
TICK_MS=500
MIN_PROFIT_USD=1

npm run liquidation:bot
```

Watch the `Loop health` log lines: `p50Ms`/`p95Ms` tell you whether you're
inside budget, `index` shows tier counts, `rpc` shows per-endpoint latency.
Only set `DRY_RUN=false` after simulations look right.

Tuning:

| Env | Default | Meaning |
|---|---|---|
| `TICK_MS` | 500 | target loop cadence |
| `SUI_RPC_URLS` | mainnet fullnode | comma-separated; reads are raced |
| `MIN_PROFIT_USD` | 1 | skip smaller opportunities |
| `CLOSE_FACTOR_PCT` | 20 | max share of debt repaid per call |
| `FLASH_FEE_BPS` | 6 | Navi flash-loan fee |
| `SWAP_COST_BPS` | 40 | slippage/staleness buffer in the profit gate |
| `MAX_CONCURRENT_EXECUTIONS` | 1 | parallel submissions (needs ≥ that many gas coins) |
| `DRY_RUN` | true | simulate, never submit |

## Where is liquidation competition actually low?

Asked directly: *"find a blockchain where it isn't highly competitive with a
lot of liquidation positions available."* The honest version of that answer
has a structural catch — **competition and opportunity are correlated.**
Liquidation bonuses attract keepers roughly in proportion to TVL and
volatility, so "many positions, few bots" is a temporary state that exists
mainly on *young* markets. What follows is the mid-2026 landscape as of this
writing; re-verify before committing, because it shifts monthly.

**Avoid (saturated):** Ethereum mainnet Aave/Compound/Spark and major L2s.
Aave alone is ~$19B TVL with professional searchers, private orderflow and
MEV auctions; a public-RPC bot has effectively zero chance there.

**Sui (this template) — moderate and structurally favorable.** Suilend and
Navi are each in the ~$700M+ TVL range with real liquidation flow, yet the
keeper ecosystem is far thinner than EVM mainnets: there is no public mempool
to snipe from, consensus is fast (~500ms), and tooling barriers (Move, PTBs,
object model) keep casual EVM bots out. Scallop even publishes a starter
liquidator, a sign the niche isn't saturated. Staying on Sui also means this
entire template remains usable — that is worth more than a marginally softer
market elsewhere.

**Lower-competition candidates (mid-2026):**

- **Monad** — EVM chain that launched with 15+ lending protocols; keeper
  infrastructure is still forming. New markets + inexperienced borrowers +
  high volatility = frequent liquidations, few established bots. The catch:
  EVM means EVM competitors can port fast.
- **HyperEVM (Hyperliquid)** — HyperLend, Felix and other money markets grew
  extremely fast after the Feb 2025 mainnet; borrowing demand is leverage-
  driven (volatile collateral), and dedicated liquidation tooling is young.
- **Berachain** — Proof-of-Liquidity incentives spawned many lending markets
  quickly; incentive-farmed positions are often carelessly managed.
- **Aptos (Aries, Echelon, etc.)** — the other Move chain; smaller than Sui
  with even fewer keepers, and your Move knowledge transfers.
- **Smaller/newer markets on established chains** — Euler V2, Fluid, and other
  sub-$2B protocols have fewer specialized bots than Aave, while inheriting
  Ethereum's user base.

Sources: [DefiLlama lending overview](https://eco.com/support/en/articles/14800882-best-defi-lending-protocols-2026-tvl-rates-risk),
[Monad lending protocols on DefiLlama](https://defillama.com/protocols/lending/monad),
[HyperLend on DefiLlama](https://defillama.com/protocol/hyperlend),
[HyperEVM ecosystem](https://eco.com/support/en/articles/15192000-what-is-hyperevm-hyperliquid-s-evm-layer-for-defi-in-2026),
[Suilend TVL](https://defillama.com/protocol/suilend),
[Navi liquidation parameters](https://naviprotocol.gitbook.io/navi-protocol-docs/protocol-parameters/lending-and-borrowing),
[Scallop liquidation docs](https://docs.scallop.io/scallop-lend/liquidations),
[scallop-liquidator-lite](https://github.com/scallop-io/scallop-liquidator-lite),
[keeper bot background](https://chainscorelabs.com/glossary/defi-lending-and-borrowing-protocols/advanced-lending-instruments/keeper-bot-liquidator-bot).

**Recommendation:** run this bot on Sui first — the architecture here (price-
push detection, tiered index, raced RPC, atomic flash-loan PTB) is exactly
what wins in a moderately competitive market, and Sui's fast finality makes
the 500ms loop meaningful. If you expand, Aptos is the cheapest port
(Move-family), Monad/HyperEVM the biggest green-field but require an EVM
rewrite of the executor layer.

## Risk notes (read before DRY_RUN=false)

- **Simulate first.** Watch dry-run output for several hours; check that
  candidate detection matches what Suilend's UI shows as at-risk positions.
- **Losing races costs gas.** Budget for aborted transactions; `minProfitUsd`
  should exceed several failed attempts' gas.
- **Oracle vs. execution price.** The bot detects with streamed prices, but
  the on-chain liquidation settles against on-chain oracle state; the 2%
  collateral-cap safety margin and `SWAP_COST_BPS` buffer absorb small skews.
- **Key management.** The wallet key funds gas only — flash loans mean no
  trading capital is at risk, but the key still signs transactions. Keep it
  isolated from other funds.
- **Protocol parameters change.** Close factors, bonuses and fees are
  governance-controlled; the values here are configurable, not constants.
