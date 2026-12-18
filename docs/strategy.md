# Strategy design and local results

Bounty: Pump.fun 6H Paper Sprint (Dec 16), slug
`u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911`. Harness
`pumpfun-replay/v2` / protocol `agent-fun/replay/v2`: 10 SOL paper, max 5
open positions, max order 100 bps of the curve's real SOL reserve,
2-slot latency, fees ~95+30 bps per side plus 0.000105 SOL tx fee per
order, no shorts or leverage. Guardrails: a round trip of at least
0.01 SOL on at least 20 distinct coins, max drawdown at most 50%.
Ranked by net PnL on an unseen 6-hour final window; a prize needs
net PnL above 0. Two executions must match byte-for-byte, so the bot
reads no clock, environment, or randomness.

## Iteration 1: mature momentum with pyramiding (rejected)

Buy coins aged at least 250 slots with broad accelerating buy pressure,
stage in (0.06 SOL first, 0.15 SOL adds into strength, up to 1.2 SOL per
position, 5 SOL exposure), exit on stop/trailing/take-profit/time/flow.

Dev window (`grade-local --driver process --worktree`):

- net PnL -1.829426038 SOL (return -0.182942603)
- 326 fills over 31 coins, 58 round trips, win rate 0.155172413,
  max drawdown 0.252418018
- fees 0.660479443 SOL curve + 0.034965000 SOL tx
- guardrails met

Lesson: by the time a curve looks mature, the move is mostly over, and
pyramid adds buy the top. Fee drag from frequent adds is large.

House pilots on the same dev window, for calibration:

- momentum pilot: net PnL -9.464338328 SOL, max drawdown 0.956509716,
  guardrails NOT met
- reversion pilot: net PnL -3.960246296 SOL, 2293 fills
- sniper pilot: net PnL -0.453041660 SOL, 837 fills over 348 coins,
  max drawdown 0.050612786, guardrails met
- equal-weight baseline: net PnL -0.019283154 SOL, guardrails NOT met
  (only 1 qualifying coin)

The dev tape is hostile to every active style; the least-bad shape is
many small, fast, early bets.

## Iteration 2: filtered opening-tape entries (shipped)

Buy only within the first slots after CreateEvent, behind a rug filter
(modest creator buy, creator has not sold, few other buyers, low sell
pressure, real reserve 1.2-25 SOL, price not already vertical). One
0.08 SOL ticket per coin (further capped by the 1%-of-reserve rule), no
adds, exits at +18% take-profit / -10% stop / trailing stop / creator
sell / flow fade / 25-slot time limit, all valued at constant-product
liquidation proceeds net of fees. Pacing probes (0.02 SOL, sold on
landing) keep the 20-coin guardrail reachable in a quiet tape; a 25%
equity drawdown halts new entries.

Variants tried on the dev window (net PnL):

- age <= 6 slots, <= 4 other buyers: -0.311126378 SOL, 348 fills,
  174 coins, max drawdown 0.035715679, guardrails met
- wider exits (+25% / -12% / 40 slots): -0.357908283 SOL
- smaller stake 0.05 SOL: -0.244200668 SOL
- tighter exits (+12% / -8% / 15 slots): -0.229008913 SOL
- age <= 3 slots, <= 3 other buyers: -0.102598272 SOL, 228 fills,
  114 coins, win rate 0.201754385, max drawdown 0.017123127,
  guardrails met (114 qualifying coins)
- age <= 3 + stake 0.05: -0.087324541 SOL (mostly reserve-capped, so
  stake changes move PnL little; 0.08 kept for upside if the final
  window has positive edge, since a prize needs net PnL above 0)

Shipped parameters are the age <= 3 / <= 3 buyers variant. Parameters
were chosen from the direction of several variants, not a single best
point, to avoid overfitting one dev window; the final window is unseen
and may behave differently. Dev PnL is still negative — on this tape
the honest claim is only that this shape loses least, keeps drawdown
near 2%, and clears the guardrails with a wide margin.

## Final local validation

Final shipped code, `grade-local --driver process --worktree --stress 5`:

- status finished, L1 regrade reproduced byte for byte
- net PnL -0.102598272 SOL (return -0.010259827, 90% interval
  -0.221879214 .. 0.027845701 SOL)
- 228 fills over 114 coins, 114 round trips, win rate 0.201754385,
  max drawdown 0.017123127, 3 rejected, 5 failed
- fees 0.105365634 SOL curve + 0.024465000 SOL tx; at 2x fees
  net PnL -0.230190689 SOL
- guardrails met (114 coins hold a round trip of at least
  0.010000000 SOL, drawdown ok)
- stress: 5 block surrogates of the dev window: median -0.20,
  p10 -0.25, p90 -0.07 SOL; 5 of 5 lost money; the dev score is
  above 4 of 5
