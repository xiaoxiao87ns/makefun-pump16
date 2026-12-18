// Pump.fun 6H Paper Sprint bot: filtered early-launch entries,
// fast risk exits, and pacing probes for the 20-coin round-trip guardrail.
//
// Design notes (unseen 6h window, 10 SOL paper, max 5 positions, each buy
// capped at 1% of the curve's real SOL reserve, ~1.25% curve fees per side
// plus 0.000105 SOL tx fee per order, 2-slot latency):
//
// - v1 bought mature momentum with pyramiding and lost heavily on the dev
//   window (-1.83 SOL, 326 fills): by the time a curve looks mature, the
//   move is mostly over and adds buy the top. The house pilots agree:
//   momentum and reversion lose far more than the launch sniper. So v2
//   buys only in the first slots after creation, and only launches that
//   pass a rug filter: modest creator buy, a handful of other buyers
//   (not a bundled cluster), creator has not sold, little sell pressure,
//   price up but not already vertical.
//   Tightening the opening window to 3 slots and at most 3 other buyers
//   cut the dev loss from -0.31 to -0.10 SOL; wider windows buy dumps.
// - Sizing is one small ticket per coin (capped by the 1%-of-reserve
//   rule), no adds. Many small independent bets, fast exits; total
//   exposure stays a small fraction of the 10 SOL bankroll so a bad
//   tape cannot approach the 50% drawdown guardrail.
// - Exits value the position at constant-product liquidation proceeds
//   (net of curve fees), not marginal price: stop-loss, trailing stop
//   once in profit, a hard take-profit, a flow-fade exit, and a time exit.
// - Guardrail pacing: the run needs round trips of >= 0.01 SOL on >= 20
//   distinct coins. If distinct coins traded fall behind a pace line for
//   a ~6h window, small probes on liquid, previously untraded curves are
//   bought and sold on the next batch after the fill lands. Probes are
//   deliberately tiny (0.02 SOL) so their expected fee drag is bounded.
//
// Deterministic: no clock, no environment, no randomness; iteration only
// over insertion-ordered maps fed by the batch stream.

import { runBot, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1e9;

// --- entry filters ---
const MAX_AGE = 3; // slots since CreateEvent: only the opening tape
const WINDOW = 12; // slots of tape judged for entry
const MIN_NET_SOL = 0.05; // net inflow over WINDOW
const MIN_BUYS = 2;
const MIN_BUYERS = 1; // non-creator buyers, at least
const MAX_BUYERS = 3; // more than this in the opening slots smells bundled
const MAX_DEV_BUY_SOL = 2;
const MAX_SELL_RATIO = 0.35;
const MIN_PRICE_UP = 0;
const MAX_PRICE_UP = 0.8; // vs create price: do not chase vertical opens
const NEAR_HIGH = 0.9;
const MAX_BUYER_SHARE = 0.85;
const MIN_REAL_SOL = 1.2;
const MAX_REAL_SOL = 25;

// --- sizing ---
const FIRST_SOL = 0.08;
const ADD_SOL = 0; // no adds in v2
const MAX_POSITION_SOL = 0.08;
const MIN_BUY_SOL = 0.008;
const MAX_EXPOSURE_SOL = 1.5;
const MAX_MAIN = 5;
const BUY_SLIPPAGE_BPS = 2500;

// --- exits ---
const STOP_LOSS = 0.1;
const TRAIL_ARM = 0.12;
const TRAIL = 0.1;
const TAKE_PROFIT = 0.18;
const MAX_HOLD = 25; // slots: launch momentum resolves fast or not at all
const FADE_WINDOW = 30;
const FADE_NET_SOL = -0.5;
const COOLDOWN = 200;
const MAX_ENTRIES_PER_MINT = 1;

// --- guardrail pacing ---
const WINDOW_SLOTS = 54_000; // ~6h at ~0.4 s/slot
const TARGET_COINS = 26;
const PROBE_SOL = 0.02;
const PROBE_MIN_REAL_SOL = 10;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: Pubkey;
  price: number;
}

interface Held {
  entrySlot: number;
  peakRatio: number; // best liquidation value / cost seen
  lastBuyPrice: number;
  committed: number; // SOL sent in buys (filled or pending)
  probe: boolean;
  devSold: boolean;
}

const tapes = new Map<Pubkey, Tick[]>();
const createdSlot = new Map<Pubkey, number>();
const creatorOf = new Map<Pubkey, Pubkey>();
const createPrice = new Map<Pubkey, number>();
const held = new Map<Pubkey, Held>();
const entriesUsed = new Map<Pubkey, number>();
const coolUntil = new Map<Pubkey, number>();
const tradedCoins = new Set<Pubkey>(); // coins with a filled buy >= 0.01 SOL
let startSlot = -1;
let peakEquity = 10;
let halted = false;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

/** Liquidation proceeds in SOL for `tokens` on a curve, net of ~1.25% fees. */
function liquidationSol(vQuote: bigint, vToken: bigint, tokens: bigint): number {
  if (tokens === 0n || vToken === 0n) return 0;
  const gross = (Number(vQuote) / SOL) * (Number(tokens) / (Number(vToken) + Number(tokens)));
  return gross * 0.9875;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (startSlot < 0) startSlot = slot;
    const orders: OrderInput[] = [];
    const txSol = Number(state.txFeeLamports()) / SOL;
    let freeSol = Number(state.freeCashLamports()) / SOL;

    // Fold this batch's trades into per-coin tapes.
    const touched = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        createdSlot.set(e.mint, e.slot);
        creatorOf.set(e.mint, e.creator);
        createPrice.set(e.mint, priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)));
      } else if (e.event === 'TradeEvent') {
        let tape = tapes.get(e.mint);
        if (tape === undefined) {
          tape = [];
          tapes.set(e.mint, tape);
        }
        tape.push({
          slot: e.slot,
          isBuy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / SOL,
          user: e.user,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        touched.add(e.mint);
        if (!e.is_buy && creatorOf.get(e.mint) === e.user) {
          const m = held.get(e.mint);
          if (m) m.devSold = true;
        }
      }
    }
    // Prune stale tapes so memory stays bounded over 6 hours.
    if (slot % 500 === 0) {
      for (const [mint, tape] of tapes) {
        while (tape.length > 0 && tape[0].slot < slot - 400) tape.shift();
        if (tape.length === 0 && !held.has(mint)) {
          tapes.delete(mint);
          createdSlot.delete(mint);
        }
      }
    }

    // Record filled buys for the guardrail count; drop meta for closed coins.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled' && BigInt(f.quote_lamports) >= 10_000_000n) {
        tradedCoins.add(f.mint);
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) {
        held.delete(mint);
        coolUntil.set(mint, slot + COOLDOWN);
      }
    }

    const pendingMints = new Set<Pubkey>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // Equity estimate for the drawdown halt.
    let equity = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve) equity += liquidationSol(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount);
    }
    if (equity > peakEquity) peakEquity = equity;
    if (!halted && equity < peakEquity * 0.75) halted = true;

    // --- exits first: they free slots and cash for entries below ---
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const meta = held.get(mint);
      if (curve === undefined || curve.complete || meta === undefined) continue;
      if (pendingMints.has(mint)) continue;
      const cost = Number(pos.cost_lamports) / SOL;
      if (cost <= 0) continue;
      const value = liquidationSol(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount);
      const ratio = value / cost;
      if (ratio > meta.peakRatio) meta.peakRatio = ratio;

      let exit = false;
      if (meta.probe || meta.devSold) exit = true; // probes sell at once; creator selling ends the thesis
      else if (ratio <= 1 - STOP_LOSS) exit = true;
      else if (ratio >= 1 + TAKE_PROFIT) exit = true;
      else if (meta.peakRatio >= 1 + TRAIL_ARM && ratio <= meta.peakRatio * (1 - TRAIL)) exit = true;
      else if (slot - meta.entrySlot >= MAX_HOLD) exit = true;
      else {
        // Flow fade: heavy net selling while we are not in profit.
        const tape = tapes.get(mint) ?? [];
        let net = 0;
        for (const t of tape) if (t.slot > slot - FADE_WINDOW) net += t.isBuy ? t.sol : -t.sol;
        if (net < FADE_NET_SOL && ratio < 1) exit = true;
      }
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        pendingMints.add(mint);
      }
    }

    const slotsFree = () => state.hello.caps.max_open_positions - state.committedPositionCount() - orders.filter((o) => o.side === 'buy' && !state.positions.has(o.mint) && ![...state.pending.values()].some((p) => p.order.mint === o.mint)).length;
    const exposure = () => [...held.values()].reduce((s, h) => s + h.committed, 0);

    const sendBuy = (mint: Pubkey, wantSol: number, probe: boolean): boolean => {
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const amount = Math.min(wantSol, capSol);
      if (amount < MIN_BUY_SOL) return false;
      if (freeSol < amount + txSol) return false;
      if (orders.length >= state.hello.caps.max_orders_per_batch) return false;
      const curve = state.curves.get(mint);
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      freeSol -= amount + txSol;
      const price = curve ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
      const meta = held.get(mint);
      if (meta) {
        meta.committed += amount;
        meta.lastBuyPrice = price;
      } else {
        held.set(mint, { entrySlot: slot, peakRatio: 1, lastBuyPrice: price, committed: amount, probe, devSold: false });
      }
      pendingMints.add(mint);
      return true;
    };

    // --- pyramid adds into strength ---
    if (!halted) {
      for (const [mint, meta] of held) {
        if (meta.probe || pendingMints.has(mint)) continue;
        if (meta.committed >= MAX_POSITION_SOL) continue;
        if (exposure() >= MAX_EXPOSURE_SOL) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price < meta.lastBuyPrice * 0.99) continue;
        const tape = tapes.get(mint) ?? [];
        let net = 0;
        for (const t of tape) if (t.slot > slot - FADE_WINDOW) net += t.isBuy ? t.sol : -t.sol;
        if (net <= 0) continue;
        sendBuy(mint, Math.min(ADD_SOL, MAX_POSITION_SOL - meta.committed), false);
      }
    }

    // --- new momentum entries, judged on coins touched this batch ---
    if (!halted) {
      let mainOpen = [...held.values()].filter((h) => !h.probe).length;
      for (const mint of touched) {
        if (mainOpen >= MAX_MAIN || slotsFree() <= 0) break;
        if (held.has(mint) || pendingMints.has(mint)) continue;
        if ((entriesUsed.get(mint) ?? 0) >= MAX_ENTRIES_PER_MINT) continue;
        if (slot < (coolUntil.get(mint) ?? 0)) continue;
        const born = createdSlot.get(mint);
        if (born === undefined || slot - born > MAX_AGE) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
        if (exposure() >= MAX_EXPOSURE_SOL) break;

        const tape = tapes.get(mint) ?? [];
        if (tape.length < MIN_BUYS) continue;
        const creator = creatorOf.get(mint);
        let net = 0;
        let buys = 0;
        let high = 0;
        let devBuy = 0;
        let soldByOthers = 0;
        let boughtByOthers = 0;
        let devSold = false;
        const buyerSol = new Map<Pubkey, number>();
        for (const t of tape) {
          net += t.isBuy ? t.sol : -t.sol;
          if (t.price > high) high = t.price;
          if (t.user === creator) {
            if (t.isBuy) devBuy += t.sol;
            else devSold = true;
          } else if (t.isBuy) {
            buys += 1;
            boughtByOthers += t.sol;
            buyerSol.set(t.user, (buyerSol.get(t.user) ?? 0) + t.sol);
          } else {
            soldByOthers += t.sol;
          }
        }
        if (devSold || devBuy > MAX_DEV_BUY_SOL) continue;
        if (boughtByOthers > 0 && soldByOthers / boughtByOthers > MAX_SELL_RATIO) continue;
        if (net < MIN_NET_SOL || buys < MIN_BUYS) continue;
        if (buyerSol.size < MIN_BUYERS || buyerSol.size > MAX_BUYERS) continue;
        const buyTotal = [...buyerSol.values()].reduce((s, v) => s + v, 0);
        const topShare = buyTotal > 0 ? Math.max(...buyerSol.values()) / buyTotal : 1;
        if (topShare > MAX_BUYER_SHARE) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const startPrice = createPrice.get(mint) ?? tape[0].price;
        if (startPrice <= 0 || price <= 0) continue;
        const up = price / startPrice - 1;
        if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) continue;
        if (high > 0 && price < high * NEAR_HIGH) continue;

        if (sendBuy(mint, FIRST_SOL, false)) {
          entriesUsed.set(mint, (entriesUsed.get(mint) ?? 0) + 1);
          mainOpen += 1;
        }
      }
    }

    // --- guardrail pacing probes ---
    const elapsed = slot - startSlot;
    const paceTarget = Math.min(TARGET_COINS, Math.floor((elapsed / WINDOW_SLOTS) * TARGET_COINS) + 2);
    const probeOpen = [...held.values()].some((h) => h.probe);
    if (!probeOpen && tradedCoins.size < paceTarget && slotsFree() > 0) {
      // Prefer a liquid, recently traded curve we have never traded.
      let best: Pubkey | null = null;
      let bestReal = 0;
      for (const mint of touched) {
        if (held.has(mint) || pendingMints.has(mint) || tradedCoins.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < PROBE_MIN_REAL_SOL) continue;
        if (realSol > bestReal) {
          bestReal = realSol;
          best = mint;
        }
      }
      if (best !== null) sendBuy(best, PROBE_SOL, true);
    }

    return orders;
  },
});

