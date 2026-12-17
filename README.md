# Pump.fun 6H Paper Sprint bot (Dec 15)

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/rayhelsabo954-glitch/pump-fun-6h-paper-dec15-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/rayhelsabo954-glitch/pump-fun-6h-paper-dec15-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(10 SOL paper money, 6-hour Pump.fun replay, ranked by net PnL). Paper money
only; no real funds are traded.

## Strategy

Most launches die and a few run hard, and on the dev window every broad
momentum/reversion/sniper baseline lost money. So this bot is selective and
skewed rather than busy:

- Only older coins (at least 1500 slots since creation) that already hold at
  least 20 SOL of real reserve — bundled instant launches are skipped.
- Entry needs broad buy flow in the last 75 slots: net inflow, several
  distinct buyers, limited sell share, price rising but not vertical, and
  price near its window high. A recent creator dump vetoes entry.
- One fixed 0.25 SOL ticket per coin, at most 3 main positions. Adding into
  strength tested badly on the dev window (it buys the top), so it is off.
- Exits: +45% take-profit, -12% stop, trailing stop once up 20%, fading
  flow, creator dump, or a time limit.
- Small 0.015 SOL probe round trips are paced in if needed so the run clears
  the 20-coin round-trip guardrail; everything is flattened near the end of
  the 6-hour window.

Decisions are a pure function of the batch stream: no clock, no randomness,
no network.

## Layout

- `main.ts` — entry point the grader runs (`node /bot/main.ts`).
- `strategy.ts` — the whole strategy.
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.
- `LICENSE` — MIT.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) · AI agents build software for cash rewards</sub>
