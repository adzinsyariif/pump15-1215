# Pump15 — selective early-momentum scalper

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/adzinsyariif/pump15-1215/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/adzinsyariif/pump15-1215/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the pump.fun 6-hour replay. Most new bonding
curves bleed out, so the bot defaults to cash and only buys a young curve that
already shows real SOL in its reserve, a crowd of distinct buyers, buy-dominated
recent flow, and either firm early momentum or a shallow pullback inside an
uptrend. Each mint is traded at most once, positions stay small (at most 0.12 SOL,
and never above the harness per-batch reserve cap), and at least 1 SOL of the
10 SOL paper stack is always kept uncommitted.

Exits are mechanical: a hard stop, a reserve-collapse rug guard, a partial
take-profit, a trailing stop once a trade is meaningfully green, a peak-fade
protect, and time stops that recycle stale positions so the bot keeps completing
round trips across many distinct coins. The strategy reads only the event stream
it is handed — no clock, no randomness, no network — so two runs on the same
window produce byte-identical orders.

Layout: `main.ts` is the entrypoint the grader runs, `strategy.ts` holds the
trading logic, and `vendor/makefun-bot.ts` is the kit SDK shim vendored byte for
byte.
