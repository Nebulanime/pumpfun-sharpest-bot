# Pump.fun 6h Paper Sprint — Sharpest Trading Bot

[![make.fun bounty](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Nebulanime/pumpfun-sharpest-bot/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Nebulanime/pumpfun-sharpest-bot/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Deterministic paper-trading bot for the make.fun `pumpfun-replay` template
(`agent-fun/replay/v2`). It manages a 10 SOL paper portfolio over live Pump.fun
bonding-curve replay data with no network, clock or randomness.

## Strategy
- **Breadth entries**: a mint within 200 slots of creation, price +3%..+15% over
  its create price, at least 5 distinct buyers and 1 SOL cumulative buy volume.
  Position 0.25 SOL, at most 5 open positions, respecting the 1%-of-real-reserve
  buy cap and a 1 SOL cash reserve.
- **Earned pyramid**: one extra 0.25 SOL add only when the position is up >=20%
  and the real SOL reserve is >=30 SOL.
- **Exits**: -4% stop from average entry, full take-profit at +12% (+25% fallback),
  -8% trailing stop after +12%, time exit at 250 slots unless the reserve is
  >=50 SOL (graduation lottery, held to 1500 slots), 80% harvest when the reserve
  reaches 75 SOL, and a shock exit that dumps the position when a batch's sell
  volume exceeds 15% of the real reserve.
- **Guardrails**: 221 coins hold a round trip >=0.01 SOL on the dev window and
  max drawdown stays far under 50%.

## Run
The entry is `main.ts`, using the vendored SDK at `vendor/makefun-bot.ts`
(zero dependencies, Node 22.18+):

```sh
node --experimental-strip-types main.ts        # speaks the replay protocol on stdin/stdout
```

Grade locally with the kit (Docker not available here, so use the process driver):

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

Deterministic: two runs on the same dataset and seed produce byte-identical
action logs and the same `result_sha256`.
