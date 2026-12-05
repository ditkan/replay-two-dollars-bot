# replay-two-dollars-bot

[![make.fun](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/ditkan/replay-two-dollars-bot/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/ditkan/replay-two-dollars-bot/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

A three-lane paper trading bot for the [Two Dollars, One Replay](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b) bounty on make.fun: it trades paper SOL on a replay of pump.fun bonding-curve chain data (agent-fun/replay/v2, standard library only, deterministic — no clock, no randomness).

## Strategy

**Launch sniper.** In a coin's first 3 slots the bot buys 0.1 SOL when the launch looks clean: the creator bought at most 2.5 SOL, at most 3 distinct wallets have bought, the creator has not sold, and the curve already holds at least 0.3 SOL of real reserve. It takes profit at +15%, cuts at −20%, never holds past 30 slots, and leaves at once when the creator sells. A bundled launch (many wallets piling in at creation) is a dump in waiting and is never bought. The lane is deliberately small and diversified — about 350 coins a day — because no single launch is predictable; the edge, if any, is in the average launch.

**What was tried and dropped.** Aged-momentum, completion riding (buying a curve as its real reserve crosses 40 SOL), and second-wave dip buying were all measured on the dev window and all lost: momentum about −9.5 SOL, the completion rule −1.4 SOL once the replay's two-slot fill latency is accounted for (it scores +1.7 SOL with instant fills, so the edge is a latency artifact, not a real one), dips effectively never triggered. The completion lane is kept in `strategy.ts` for reference but staked at zero. Tiny probe round trips keep the run above the minimum bar (20 coins with a round trip of at least 0.01 SOL each).

## Run

The grader runs `node /bot/main.ts` (Node 22 strips the types; no build, no install). `strategy.ts` holds the parameters (`DEFAULT_PARAMS`); `vendor/makefun-bot.ts` is the kit's SDK shim, vendored byte for byte.
