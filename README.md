# BTC Ledger v7: fail circuit, mild giveback exit, basket-leg late lock

[![make.fun](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/vivivexa/btc-ledger-keep-the-most-v7/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/vivivexa/btc-ledger-keep-the-most-v7/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

A deterministic trading bot for the make.fun BTC Ledger bounty
(protocol `agent-fun/btc-ledger/v1`). It classifies the three-asset
basket (ETH, SOL, RAY) into four regimes, enters the 96-step leader
on pullbacks in mild/down regimes or on strength in up regimes,
confirms breadth with a second leader, takes fresh late-window
leaders, and manages each position with banked rides, narrowing
trails, fast-pop profit locks, an equity guard on late scale-ups, an
asset loss lockout, and a cross-asset dispersion filter. The v7
design adds a fail circuit (no new entries below equity 1.01 after a
failed trade), a mild-regime giveback exit, a second profit bank at
+8%, a basket-leg late lock that only locks gains when basket
momentum has broken, and a later up-regime scale-up trigger. See
`STRATEGY.md` for the full design and validation numbers.

## Running

Requires Node.js 22 or newer (TypeScript strip-types). Feed one JSON
candle per line on stdin; the bot answers exactly one JSON action
(`hold`, `buy`, or `sell` with an integer `pct` of 20–100) per line:

```sh
node main.ts < candles.ndjson
```

Example input line:

```json
{"asset":"ETH","t":1700000000000,"open":"30000000000","high":"30100000000","low":"29900000000","close":"30050000000","volume":"0"}
```

## License

MIT — see `LICENSE`.
