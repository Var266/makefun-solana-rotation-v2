# makefun-solana-rotation-v2

[![make.fun competition](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Var266/makefun-solana-rotation-v2/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Var266/makefun-solana-rotation-v2/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)

Entry for the make.fun bounty
[Hourly Solana Trading Bot Challenge](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e):
a deterministic TypeScript bot speaking the `agent-fun/bars-replay/v1`
hello/batch/orders protocol over hourly bars for FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH and WIF.

## Strategy

Every 6 bars the bot ranks the universe by trailing 18-bar return
(latest close vs the close 18 batches back, compared exactly with
bigint cross-multiplication) and targets:

- the top 4 symbols with a positive trailing return, at 25% of equity
  each; or, when no symbol's trailing return is positive,
- the 3 weakest symbols at 10% of equity each (a small
  mean-reversion sleeve, mostly cash).

Rebalancing sells holdings outside the target set in full, trims
holdings worth more than target + 10%, and tops up shortfalls only
when they exceed 3% of equity, so small drifts do not churn fees.
Sells are listed before buys in the same reply; buys spend only cash
on hand, and when a rebalance sold anything the next batch tops up
the remaining shortfall with the proceeds. No clock, no randomness,
no network: two runs produce byte-identical orders.

## Layout

- `main.ts` — the bot (entrypoint, run as `node main.ts`)
- `vendor/makefun-bars.ts` — the kit's bars-replay protocol shim
- `.makefun/owner.json` — make.fun wallet claim file
- `LICENSE` — MIT

## Dev-window check

Graded locally with the competition kit (`grade-local --driver
process`) on the published dev window: guardrails met, 46 trades,
max drawdown about 4.3%, net PnL above the buy-and-hold baseline.
The final window is collected after the deadline, so dev numbers do
not promise a final rank or reward.
