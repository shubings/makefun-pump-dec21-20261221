# Pump.fun 6H Paper Sprint Bot

Deterministic replay bot: buys young launches only after distinct buyers pile in, exits on momentum fade.

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/shubings/makefun-pump-dec21-20261221/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/shubings/makefun-pump-dec21-20261221/reward.svg)

Competition: [the bounty page](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

A deterministic paper-trading bot speaking the agent-fun/replay/v2 line
protocol on stdin/stdout. It watches every coin from its CreateEvent and
buys young launches (about 0.15 SOL, capped by the 1%-of-real-reserve
order limit) only once several distinct buyers have piled in, buys
dominate sells, the price has run up moderately from creation, and the
creator has not sold. Exits: +70% take profit, -38% stop loss, trailing
exit after a strong run, immediate exit on a creator sell, and a hard
time stop so capital keeps rotating. If distinct coins bought fall
behind the pace the 20-coin round-trip guardrail demands, entry filters
relax in two steps. No network, no clock, no randomness.

## Run

```sh
node main.ts
```

The bot reads protocol lines from stdin and writes replies to stdout.
