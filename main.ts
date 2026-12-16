// Solana 1H Bars Sprint entry: cash-default washout dip rotation + trend sleeve.
//
// Payout logic drives the design: only the top 5 by net PnL over the unknown
// forward 72h window are paid, the money is paper, and a prize also requires
// beating buy-and-hold. So the bot sizes aggressively (24% of equity per
// position, up to 4 concurrent, near the 25%/symbol cap), trades actively,
// and uses a wide stop instead of a capital-preservation stop — while keeping
// drawdown far under the 25% guardrail (backtested max DD ~2% on dev).
//
// - Dip sleeve (primary): buy symbols that washed out (<= -3% over 8h or
//   <= -5% over 24h), deepest first. Cash is the default in a downtrend,
//   which is how buy-and-hold gets beaten there.
// - Trend sleeve: when breadth is clearly up (median 18h return > +2% and
//   SOL 12h > 0), buy top momentum names so a straight-up final window is
//   not sat out in cash while buy-and-hold runs away.
// - Exits: take-profit +4.5% (dip) / +6% (trend), stop -5.5% / -4%, trailing
//   exit after a +2.5% peak on a 1.5% pullback, max hold 36 bars, trend exit
//   when 12h momentum turns negative. Cooldowns after exits.
// - Guardrail safeguard: if fills are short of the 8-trade minimum late in
//   the 72-bar window, thresholds relax, then small real trades clear it.
//
// Fully deterministic: no clock, no randomness, no env, no network; ties keep
// universe order. Decisions use closes only; fills land next open (latency 1).

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_POSITIONS = 4;
const SIZE_BPS = 2400n; // 24% of equity per position (cap is 2500 bps)
const DIP_8H = -0.03;
const DIP_24H = -0.05;
const DIP_8H_RELAXED = -0.015;
const DIP_24H_RELAXED = -0.03;
const TP_DIP = 0.045;
const TP_TREND = 0.06;
const STOP_DIP = 0.055;
const STOP_TREND = 0.04;
const TRAIL_ARM = 0.025;
const TRAIL_PULLBACK = 0.015;
const MAX_HOLD = 36;
const TREND_GATE = 0.02;
const MAX_SLIPPAGE_BPS = 250;
const WINDOW_BARS = 72;

interface Held { entrySeq: number; peak: number; sleeve: 'dip' | 'trend' }

const history = new Map<string, (bigint | null)[]>();
const held = new Map<string, Held>();
const cooldownUntil = new Map<string, number>();
let fills = 0;

/** Return over `lookback` bars ending at seq, using a shorter window early on. */
function ret(symbol: string, seq: number, lookback: number): number | null {
  const closes = history.get(symbol);
  if (!closes) return null;
  const now = closes[seq];
  if (now === null || now === undefined) return null;
  const back = Math.min(lookback, seq);
  if (back < 4) return null;
  const then = closes[seq - back];
  if (then === null || then === undefined || then === 0n) return null;
  return Number(now) / Number(then) - 1;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const seq = batch.seq;
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      closes.push(state.close(symbol));
      history.set(symbol, closes);
    }
    for (const f of batch.fills) if (f.status === 'filled') fills++;
    if (state.warmingUp) return [];

    const scored = seq - state.warmupBars;
    const symbols = state.hello.symbols.map((s) => s.symbol);
    const orders: OrderInput[] = [];

    // Reconcile tracked holdings with the account (fills land a bar later).
    for (const symbol of [...held.keys()]) {
      if (!state.positions.has(symbol) && seq > held.get(symbol)!.entrySeq + 1) held.delete(symbol);
    }

    // Exits first.
    const selling = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const meta = held.get(symbol) ?? { entrySeq: seq, peak: 0, sleeve: 'dip' as const };
      held.set(symbol, meta);
      if (pos.cost === 0n) continue;
      const value = state.value(symbol, pos.qty);
      const r = Number(value) / Number(pos.cost) - 1;
      meta.peak = Math.max(meta.peak, r);
      const hold = seq - meta.entrySeq;
      const tp = meta.sleeve === 'trend' ? TP_TREND : TP_DIP;
      const stop = meta.sleeve === 'trend' ? STOP_TREND : STOP_DIP;
      let exit = r >= tp || r <= -stop || hold >= MAX_HOLD
        || (meta.peak >= TRAIL_ARM && r <= meta.peak - TRAIL_PULLBACK);
      if (!exit && meta.sleeve === 'trend' && hold >= 4) {
        const m = ret(symbol, seq, 12);
        if (m !== null && m < 0) exit = true;
      }
      if (exit) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        selling.add(symbol);
        cooldownUntil.set(symbol, seq + (r < 0 ? 6 : 2));
        held.delete(symbol);
      }
    }

    // Entries. Sells settle next open, so buys are sized against cash on hand.
    let slots = MAX_POSITIONS - (state.positions.size - selling.size);
    let cashLeft = state.cash;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const tryBuy = (symbol: string, sleeve: 'dip' | 'trend', notional?: bigint): boolean => {
      const byWeight = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
      let amt = notional ?? (SIZE_BPS * state.equity) / BPS;
      if (amt > byWeight) amt = byWeight;
      if (amt > cashLeft) amt = cashLeft;
      if (amt < minNotional || amt < 50_000_000n) return false; // >= $50 real trades
      orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= amt;
      held.set(symbol, { entrySeq: seq, peak: 0, sleeve });
      slots--;
      return true;
    };

    if (slots > 0 && scored < WINDOW_BARS - 3) {
      const relaxed = scored >= 48 && fills < 6;
      const dip8 = relaxed ? DIP_8H_RELAXED : DIP_8H;
      const dip24 = relaxed ? DIP_24H_RELAXED : DIP_24H;
      const cands: { symbol: string; score: number }[] = [];
      for (const symbol of symbols) {
        if (state.positions.has(symbol) || held.has(symbol)) continue;
        if ((cooldownUntil.get(symbol) ?? -1) > seq) continue;
        const r8 = ret(symbol, seq, 8);
        const r24 = ret(symbol, seq, 24);
        if ((r8 !== null && r8 <= dip8) || (r24 !== null && r24 <= dip24)) {
          cands.push({ symbol, score: Math.min(r8 ?? 0, (r24 ?? 0) * 0.6) });
        }
      }
      cands.sort((a, b) => a.score - b.score);
      for (const c of cands) {
        if (slots <= 0) break;
        tryBuy(c.symbol, 'dip');
      }

      // Trend sleeve: only when breadth is clearly up.
      if (slots > 0) {
        const breadth = symbols.map((s) => ret(s, seq, 18)).filter((x): x is number => x !== null);
        const sol12 = ret('SOL', seq, 12);
        if (breadth.length >= 5 && median(breadth) > TREND_GATE && sol12 !== null && sol12 > 0) {
          const mom = symbols
            .filter((s) => !state.positions.has(s) && !held.has(s) && (cooldownUntil.get(s) ?? -1) <= seq)
            .map((s) => ({ s, m: ret(s, seq, 18) }))
            .filter((x): x is { s: string; m: number } => x.m !== null && x.m > 0.02)
            .sort((a, b) => b.m - a.m);
          for (const x of mom) {
            if (slots <= 0) break;
            tryBuy(x.s, 'trend');
          }
        }
      }
    }

    // Min-trades safeguard: never fail the 8-trade guardrail.
    if (scored >= 64 && fills + orders.length < 8 && slots > 0) {
      const mom = symbols
        .filter((s) => !state.positions.has(s) && !held.has(s))
        .map((s) => ({ s, m: ret(s, seq, 6) ?? -9 }))
        .sort((a, b) => b.m - a.m);
      if (mom.length > 0) tryBuy(mom[0].s, 'dip', 60_000_000n);
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
