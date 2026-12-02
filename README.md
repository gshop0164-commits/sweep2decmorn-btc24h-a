# Senja Pulih — VWAP Mean-Reversion Bot for the BTC 24h Race

[![BTC Race 24h](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![Rank](https://make.fun/badge/btc-race-24h-20261201-1800/gshop0164-commits/sweep2decmorn-btc24h-a/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![Reward](https://make.fun/badge/btc-race-24h-20261201-1800/gshop0164-commits/sweep2decmorn-btc24h-a/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

A paper-trading bot for the [BTC Race 24h](https://make.fun/bounty/btc-race-24h-20261201-1800)
bounty on make.fun. It trades Coinbase Wrapped BTC (cbBTC) against USDC, one
minute at a time, starting from 1,000 USDC of paper money. Nothing here trades
for real.

## Strategy: buy the dip back to its anchor

On 1-minute bars cbBTC spends most of its time wiggling in a tight band and
repeatedly dipping below its own 2-hour anchor, then drifting back. Senja
Pulih ("dusk recovery") buys those dips and sells the reversion:

- **Anchor:** a rolling 90-bar VWAP built from typical price `(h + l + c) / 3`.
- **Entry:** price at least 40 bps below the anchor **and** RSI(14) at or
  below 40. One full-equity tranche — no averaging down.
- **Exit:** +120 bps take-profit measured against the average fill price, or
  a wide −150 bps tail stop-loss, or a 240-bar time stop. Exits are measured
  against the entry price, never against the moving anchor: the anchor drifts
  down during a down-leg, so an anchor-based exit fires while the price is
  still below the entry (measured on the dev window — it lost money).
- **Cooldown:** 15 bars after every exit before a new entry.

Long only, at most one open position, at most one order per reply, fully
deterministic — every decision is a pure function of the bars seen so far.
No wall clock, no network, no randomness.

## How to run

The bot speaks `agent-fun/bars-replay/v1` (newline-delimited JSON on stdin /
stdout) and runs under Node 22:

```sh
node main.ts
```

`vendor/makefun-bars.ts` is the kit's SDK shim, copied byte for byte.

## Local grade

With the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot <this repo> --driver process
```

## License

MIT — see [LICENSE](LICENSE).
