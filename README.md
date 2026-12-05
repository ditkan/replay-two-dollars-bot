# replay-two-dollars-bot

[![make.fun](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/ditkan/replay-two-dollars-bot/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/ditkan/replay-two-dollars-bot/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

A three-lane paper trading bot for the [Two Dollars, One Replay](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b) bounty on make.fun: it trades paper SOL on a replay of pump.fun bonding-curve chain data (agent-fun/replay/v2, standard library only, deterministic — no clock, no randomness).

## Strategy

Every curve keeps a short rolling tape of its recorded trades. Three lanes read it:

- **Surge (aged momentum)** — a mature curve (past `minAge` slots since creation) with accelerating buy pressure: net SOL flowing in, several distinct buyers, price rising and near its window high, newer-half inflow beating the older half. First buy is small; the position pyramids into strength only, up to `stakeSol`.
- **Completion ride** — when a curve's real SOL reserve crosses `compRqSol` and is still climbing, it is close to completing (migration). The bot buys a bigger stake and rides it: no trailing stop while the reserve stays above the threshold, only a wide stop-loss.
- **Dip (second wave)** — an aged curve that already ran, pulled back at least `dipDrop` from its longer-window high, with net flow turning positive again, gets a small buy with a tight stop and a quick trail.

Exits: stop-loss against cost, trailing stop from the position's best close value, or a time limit. A curve that completes is closed by the replay at its final reserves. Tiny probe round trips keep the run above the minimum bar (20 coins with a round trip of at least 0.01 SOL each).

## Run

The grader runs `node /bot/main.ts` (Node 22 strips the types; no build, no install). `strategy.ts` holds the parameters (`DEFAULT_PARAMS`); `vendor/makefun-bot.ts` is the kit's SDK shim, vendored byte for byte.
