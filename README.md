[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/bright-sparrow-38/token-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/bright-sparrow-38/token-radar/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

# Token Radar

Entry for make.fun's [“Build the best token launch radar”](https://make.fun/bounty/token-radar-01) bounty.

A Node 22 program (standard library only) that reads the sealed DefiLlama
snapshot and ranks pre-token protocols by implied value. The multiple is not
assumed: each protocol is valued at the median market-cap/TVL its own
category's already-tokenized protocols trade at, blended geometrically with
the global median and clamped — then the usual growth and maturity
multipliers apply. The board covers the full 40-protocol watchlist plus 160
early protocols below the $50M floor, each with a seven-step farm plan
derived from its category, chains, TVL and age.

The static dashboard (no network) renders the board, recomputes every row's
implied value from the row itself, and shows the model's workings and farm
plan per protocol.

Run it:

```
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>
```

Model version: `radar-3-catmed` (see `lib/model.ts`).
