// Broad-demand ladder for the pump.fun bonding-curve paper replay.
//
// Idea: most sampled curves die, a small tail runs toward graduation (real SOL
// reserve ~85), and price scales roughly with (30 + realReserve)^2, so the
// payoff is convex in reserve growth. The bot therefore buys breadth, not
// conviction: a small first clip on any curve showing broad, accelerating
// demand (many distinct buyers, net inflow large relative to its reserve,
// price near its window high, no single wallet dominating), then ladders
// adds only while demand keeps confirming and the price steps up. Position
// size is capped as a share of the curve's own reserve so our exit does not
// become the dump. Exits are mechanical: a cost stop, a trailing stop once
// in profit, a flow-fade exit, a time stop, and partial banking as the
// reserve approaches graduation. Tiny probe round trips pace the run to the
// 20-coin guardrail if main entries are scarce.
//
// Deterministic: no clock, no randomness; block time comes from the events.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number; // entry lookback, slots
  minAge: number; // slots since create before entry
  minRq: number; // real SOL reserve bounds at entry
  maxRq: number;
  minNetRel: number; // net inflow over window, as share of reserve
  minNetAbs: number; // ...and at least this many SOL
  minBuys: number;
  minBuyers: number;
  minBuyShare: number; // buy SOL / total SOL in window
  maxBuyerShare: number; // largest wallet share of buy SOL
  minUp: number; // price rise over window bounds
  maxUp: number;
  nearHigh: number; // price >= nearHigh * window high
  minDd: number; // drawdown from window high bounds (dip entry)
  maxDd: number;
  minTrades: number; // trades in entry window
  accel: number; // newer-half net >= accel * older-half net (when older > 0)
  initialSol: number;
  addSol: number;
  addStep: number; // price step above last add before adding again
  addGap: number; // min slots between adds
  stakeRel: number; // stake cap = stakeBase + stakeRel * reserve
  stakeBase: number;
  stakeMax: number;
  maxExposure: number;
  maxMain: number;
  stopLoss: number; // exit if value < cost * (1 - stopLoss)
  trailArm: number; // trailing arms at peak >= cost * (1 + trailArm)
  trail: number; // exit if value < peak * (1 - trail)
  fadeWindow: number;
  fadeRel: number; // exit if net flow < -max(fadeAbs, fadeRel * reserve)
  fadeAbs: number;
  fadeMaxGain: number; // fade exit only while value < cost * (1 + fadeMaxGain)
  maxHold: number; // slots; time stop unless up timeHoldGain
  timeHoldGain: number;
  hardHold: number; // slots; always exit (unless near graduation)
  bankRq1: number; // sell bankFrac at these reserves
  bankRq2: number;
  bankFrac: number;
  cooldown: number;
  maxEntries: number;
  buySlipBps: number;
  probeSol: number;
  compRq: number; // completion-bound book: reserve at/above this with broad demand gets priority + size
  compBuyers: number;
  compMult: number;
  targetCoins: number;
}

// Chosen on four fresh 6h slices of the dev window (the final's shape),
// preferring flat neighbourhoods over the single best cell: extreme buyer
// breadth (>=100 distinct buyers in 300 slots) after an 8-55% dip from the
// window high, plus a completion-bound book at reserve >= 55.
export const DEFAULT_PARAMS: Params = {
  window: 300,
  minAge: 60,
  minRq: 12,
  maxRq: 70,
  minNetRel: 0.25,
  minNetAbs: 2,
  minBuys: 4,
  minBuyers: 100,
  minBuyShare: 0.52,
  maxBuyerShare: 0.35,
  minUp: -0.2,
  maxUp: 4,
  nearHigh: 0.6,
  minDd: 0.08,
  maxDd: 0.55,
  minTrades: 0,
  accel: 0.3,
  initialSol: 0.35,
  addSol: 0.45,
  addStep: 0,
  addGap: 4,
  stakeRel: 0.12,
  stakeBase: 0.25,
  stakeMax: 4.0,
  maxExposure: 9.5,
  maxMain: 4,
  stopLoss: 0.13,
  trailArm: 0.12,
  trail: 0.18,
  fadeWindow: 60,
  fadeRel: 0.03,
  fadeAbs: 0.6,
  fadeMaxGain: 0.15,
  maxHold: 6000,
  timeHoldGain: 0.2,
  hardHold: 22000,
  bankRq1: 62,
  bankRq2: 76,
  bankFrac: 0.5,
  cooldown: 400,
  maxEntries: 3,
  buySlipBps: 1200,
  probeSol: 0.02,
  compRq: 55,
  compBuyers: 40,
  compMult: 2.5,
  targetCoins: 23,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peak: number;
  invested: number;
  filled: boolean;
  exiting: boolean;
  lastAddPrice: number;
  lastAddSlot: number;
  banked: number;
  stakeMult: number;
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Set<Pubkey>();
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.fadeWindow) + 40;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  // Entry score, or -1 when the tape does not show broad accelerating demand.
  const entryScore = (t: Tape, now: number, rq: number): number => {
    if (rq < p.minRq || rq > p.maxRq) return -1;
    if (t.created === null || now - t.created < p.minAge) return -1;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let trades = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      trades++;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    const net = buySol - sellSol;
    const comp = rq >= p.compRq && byUser.size >= p.compBuyers && net > 0;
    if (!comp && (buys < p.minBuys || byUser.size < p.minBuyers || trades < p.minTrades)) return -1;
    if (!comp && net < Math.max(p.minNetAbs, p.minNetRel * rq)) return -1;
    if (buySol <= 0 || buySol / (buySol + sellSol) < p.minBuyShare) return -1;
    if (startPrice <= 0 || last <= 0) return -1;
    const up = last / startPrice - 1;
    if (!comp && (up < p.minUp || up > p.maxUp)) return -1;
    if (last < high * p.nearHigh) return -1;
    const dd = high > 0 ? 1 - last / high : 0;
    if (!comp && (dd < p.minDd || dd > p.maxDd)) return -1;
    if (comp && dd > 0.3) return -1;
    if (netNew <= 0) return -1;
    if (netOld > 0 && netNew < p.accel * netOld) return -1;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return -1;
    return net / rq + byUser.size * 0.01 + (comp ? 10 : 0);
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) myCoins.add(f.mint);
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingSide = new Map<Pubkey, string>();
      for (const po of state.pending.values()) pendingSide.set(po.order.mint, po.order.side);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      let free = Number(state.freeCashLamports()) / LAMPORTS;

      // Exits and banking first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingSide.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries = Math.max(0, t.entries - 1);
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rq = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peak) h.peak = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        let exit = h.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peak >= cost * (1 + p.trailArm) && value < h.peak * (1 - p.trail)) exit = true;
        if (!exit && value < cost * (1 + p.fadeMaxGain) && flow(t, now, p.fadeWindow) < -Math.max(p.fadeAbs, p.fadeRel * rq)) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.timeHoldGain) && rq < 55) exit = true;
        if (!exit && now - h.opened > p.hardHold && rq < 55) exit = true;
        if (exit) {
          h.exiting = true;
          if (pendingSide.get(mint) === 'sell' || orders.length >= cap) continue;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          continue;
        }
        // Bank a fraction as graduation approaches; keep the rest for the close.
        const bankAt = h.banked === 0 ? p.bankRq1 : h.banked === 1 ? p.bankRq2 : Infinity;
        if (rq >= bankAt && !pendingSide.has(mint) && orders.length < cap) {
          const sellTokens = (pos.token_amount * BigInt(Math.round(p.bankFrac * 1000))) / 1000n;
          if (sellTokens > 0n) {
            orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: 10_000 });
            h.banked++;
          }
        }
      }

      // Probe exits: sell as soon as the probe buy lands.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingSide.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingSide.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Adds to held positions, then fresh entries ranked by score.
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      const buyClip = (mint: Pubkey, want: number): number => {
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposure - exposure, free - tx - 0.05);
        if (amount < 0.02) return 0;
        amount = Math.floor(amount * LAMPORTS) / LAMPORTS;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.round(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        return amount;
      };

      for (const mint of traded) {
        if (orders.length >= cap) break;
        const h = held.get(mint);
        if (h === undefined || h.exiting || !h.filled || pendingSide.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const rq = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rq > 72) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (now - h.lastAddSlot < p.addGap) continue;
        if (price < h.lastAddPrice * (1 + p.addStep)) continue;
        if (flow(tapeOf(mint), now, p.window) <= 0) continue;
        const stakeCap = Math.min(p.stakeMax * h.stakeMult, (p.stakeBase + p.stakeRel * rq) * h.stakeMult);
        if (h.invested >= stakeCap - 0.02) continue;
        const amount = buyClip(mint, Math.min(p.addSol, stakeCap - h.invested));
        if (amount > 0) {
          h.invested += amount;
          h.lastAddPrice = price;
          h.lastAddSlot = now;
        }
      }

      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      const candidates: { mint: Pubkey; score: number; price: number; rq: number }[] = [];
      for (const mint of traded) {
        if (held.has(mint) || probes.has(mint) || pendingSide.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        const rq = Number(curve.real_quote_reserves) / LAMPORTS;
        const score = entryScore(t, now, rq);
        if (score < 0) continue;
        candidates.push({
          mint,
          score,
          rq,
          price: Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves),
        });
      }
      candidates.sort((a, b) => b.score - a.score);
      for (const c of candidates) {
        if (orders.length >= cap || slotsLeft <= 0 || held.size >= p.maxMain) break;
        const mult = c.rq >= p.compRq ? p.compMult : 1;
        const amount = buyClip(c.mint, p.initialSol * mult);
        if (amount <= 0) continue;
        held.set(c.mint, {
          opened: now,
          peak: 0,
          invested: amount,
          filled: false,
          exiting: false,
          lastAddPrice: c.price,
          lastAddSlot: now,
          banked: 0,
          stakeMult: mult,
          lastValue: 0,
        });
        tapeOf(c.mint).entries++;
        slotsLeft--;
      }

      // Guardrail pacing: 20+ coins with a round trip. Probe tiny clips on
      // liquid curves when the coin count lags a 5-hour pace.
      if (firstTime !== null && lastTime !== null && probes.size === 0 && slotsLeft > 0) {
        const elapsedH = (lastTime - firstTime) / 3600;
        const paceTarget = Math.min(p.targetCoins, 3 + elapsedH * 4.5);
        if (myCoins.size < paceTarget && free > p.probeSol + 2 * tx + 0.05) {
          for (const mint of traded) {
            if (orders.length >= cap) break;
            if (held.has(mint) || probes.has(mint) || pendingSide.has(mint) || state.positions.has(mint)) continue;
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const rq = Number(curve.real_quote_reserves) / LAMPORTS;
            if (rq < 6 || rq > 70) continue;
            if (Number(state.maxBuyLamports(mint)) / LAMPORTS < p.probeSol) continue;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.round(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.add(mint);
            free -= p.probeSol + tx;
            break;
          }
        }
      }
      return orders;
    },
  };
}
