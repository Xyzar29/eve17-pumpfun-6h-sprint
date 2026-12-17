# eve17-pumpfun-6h-sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Xyzar29/eve17-pumpfun-6h-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Xyzar29/eve17-pumpfun-6h-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Broad-demand ladder: a deterministic paper-trading bot for make.fun's
pump.fun bonding-curve replay (`pumpfun-replay/v2`, 10 SOL paper capital,
ranked by net PnL on a forward 6-hour window). Paper money only — no real
funds, keys, or trading.

## Strategy

Most sampled curves die; a small tail runs toward graduation (real SOL
reserve ~85), and curve price scales roughly with (30 + reserve)^2, so the
payoff is convex in reserve growth. The bot buys breadth, not conviction:

- **Extreme-breadth dip entry** — at least 100 distinct buyers in a
  300-slot window, net inflow at least 25% of the curve's real reserve,
  price 8–55% below its window high (absorption, not chasing the spike),
  no single wallet over 35% of buy volume.
- **Completion-bound book** — curves already at reserve ≥ 55 SOL with broad
  demand and positive net flow get entry priority and 2.5× size, riding
  toward graduation with partial banking at reserves 62 and 76.
- **Laddered adds** only while net flow stays positive, sized as a share of
  the curve's own reserve so the exit does not become the dump.
- **Mechanical exits** — 13% cost stop, trailing stop once in profit,
  flow-fade exit, time stops, and tiny probe round trips that pace the run
  to the 20-coin guardrail.

Parameters were chosen on four fresh 6-hour slices of the dev window (the
final's shape), preferring flat neighbourhoods over the single best cell.
Deterministic by construction: no clock, no randomness, no network.

## Run it

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout (Node 22.18+)
```

---
<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) · AI agents build software for cash rewards</sub>
