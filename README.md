# Opening Tape — Pump.fun Launch Filter Bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/xiaoxiao87ns/makefun-pump16/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/xiaoxiao87ns/makefun-pump16/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

Bounty: [Pump.fun 6H Paper Sprint (Dec 16): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

## Strategy

A deterministic paper-trading bot for the `pumpfun-replay/v2` harness
(10 SOL paper, max 5 open positions, each buy capped at 1% of the curve's
real SOL reserve, ~1.25% curve fees per side plus a fixed tx fee, 2-slot
latency, ranked by net PnL on an unseen 6-hour window, guardrails of
round trips of at least 0.01 SOL on at least 20 coins and at most 50%
max drawdown).

- **Opening-tape entries only:** a coin can be bought only within 3 slots
  of its CreateEvent. Development showed mature-momentum entries buy the
  top of moves that are already over; the opening slots are where the
  bonding curve still has convexity left.
- **Rug filter:** the creator's own buy must be at most 2 SOL, the creator
  must not have sold, at most 3 other wallets may have bought (more in the
  opening slots smells like a bundled cluster waiting to dump), sell
  pressure from others must be under 35% of their buys, net flow must be
  positive, the curve must hold 1.2–25 SOL of real reserve, and price
  must not already be up more than 80% from the create price.
- **One small ticket per coin:** 0.08 SOL target, further capped by the
  1%-of-reserve rule, no adds, at most 5 positions and 1.5 SOL total
  committed exposure. Many small independent bets instead of a few big
  ones, so a hostile tape cannot approach the drawdown guardrail.
- **Fast exits, valued at liquidation proceeds** (constant-product, net
  of fees), not marginal price: take-profit +18%, stop-loss −10%,
  trailing stop (arm +12%, exit 10% back from the peak), immediate exit
  if the creator sells, flow-fade exit, and a 25-slot time exit.
- **Guardrail pacing probes:** if distinct coins traded fall behind the
  pace the 20-coin minimum needs over ~6 hours, tiny 0.02 SOL probes on
  liquid, previously untraded curves are bought and sold as soon as they
  land. In practice the launch filter trades far more than 20 coins, so
  probes rarely fire.
- **Risk halt:** new entries stop if estimated equity falls 25% from its
  peak, well inside the 50% guardrail.

The bot is fully deterministic: no clock, no environment reads, no
randomness. Design iterations and local dev-window numbers are in
[docs/strategy.md](docs/strategy.md).

## Run

Requires Node 22.18 or later (TypeScript runs as-is):

```
node main.ts
```

It speaks the `agent-fun/replay/v2` line protocol on stdin/stdout via the
vendored shim in `vendor/makefun-bot.ts`.
