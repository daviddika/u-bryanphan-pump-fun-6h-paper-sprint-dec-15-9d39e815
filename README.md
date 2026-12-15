# Ensemble Paper Bot: Reserve Climb, Crowd Momentum, Sweep

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/daviddika/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/daviddika/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for make.fun's pumpfun-replay harness.
Paper money only; no real funds are traded.

## Strategy

Three sleeves share the same rug filters (creator already sold, creator
loaded up in the launch slot, or lifetime sells above half of lifetime
buys all skip a coin; a creator sell or one sell taking 30% or more of
the real reserve exits a holding immediately):

- **Reserve climb** (main risk): real reserve 40-85 SOL with at least 8
  distinct non-creator buyers. 0.5 SOL tickets (capped by the harness
  order-size rule), take profit +15%, stop loss -20%, 600-slot hold that
  stretches while the position is up 25% or more.
- **Crowd momentum** (small): age 40-1,200 slots, at least 45 buyers and
  70 trades, sell/buy count at most 0.25, reserve at least 8 SOL, price
  1.15-2.2x creation, and at least 1.5 SOL of fresh buys from 12 or more
  wallets in the last 120 slots. 0.05/0.08 SOL tickets, take profit +35%,
  stop loss -18%, trailing exit once up 50%, stale and max-hold exits.
- **Sweep** (breadth): age at most 40 slots, reserve at least 3 SOL, at
  least 5 buyers, buy SOL at least 1.5x sell SOL. 0.02 SOL tickets, take
  profit +12%, stop loss -18%, 15-slot hold, at most 25 trips and 3 open.
- **Probe backstop**: 0.011 SOL sold on landing, at most 12, only while
  the 20-coin round-trip pace is behind.

Global risk rules: at most 5 open positions (harness cap), at most 5 SOL
of cost exposure, tickets halved below 9.7 SOL equity, real risk stops
below 9.45 SOL equity, no re-entry into a coin, no split orders.

## Determinism

No clock, no randomness, no network, no environment reads. Every decision
is a pure function of the hello and the batches received, so the two
grading executions produce identical orders.

## Layout

- `main.ts` - entrypoint, hands the strategy to the vendored shim.
- `strategy.ts` - the ensemble rules above.
- `vendor/makefun-bot.ts` - the kit's replay SDK, copied unchanged.
