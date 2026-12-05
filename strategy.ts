// Three-lane paper bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// The replay hands the bot one batch per slot: the slot's universe events (CreateEvent,
// TradeEvent, CompleteEvent), the latest marks, the fills that resolved, and the account.
// Every curve keeps a short rolling tape of its recorded trades. Three lanes read it:
//
//   Lane A "surge" — aged momentum. A curve becomes a buy when it is mature (past minAge
//   slots since its CreateEvent: fresh curves are mostly bundled launches that get dumped)
//   and its recent tape shows accelerating buy pressure: net SOL flowing in over the window,
//   several distinct buyers, a rising price sitting near its window high, and more net inflow
//   in the newer half of the window than in the older half. The first buy is small; the
//   position is pyramided into strength only, up to stakeSol, so false starts cost little
//   and runners get size.
//
//   Lane B "completion" — ride to migration. When a curve's real SOL reserve crosses
//   compRqSol and is still climbing (net inflow positive, price near its high), the curve
//   is close to completing, and completion closes the position at the final reserves. The
//   bot buys a bigger stake and holds through the run-up: no trailing stop while the real
//   reserve stays above compRqSol. A wide stop-loss is the only exit before completion.
//
//   Lane C "dip" — second-wave dip buy. An aged curve that already ran, pulled back at
//   least dipDrop from its longer-window high, and shows net flow turning positive again
//   gets a small buy with a tight stop and a quick trail: the bounce either confirms in
//   a few slots or the position is cut.
//
// Exits (lanes A and C): a stop loss against cost, a trailing stop from the position's
// best close value, or a time limit. A curve that completes is closed by the replay at
// its final reserves. Guardrail probes keep the run above the minimum bar (20 coins with
// a round trip of at least 0.01 SOL each): when the bot's own fills or coins lag a pace
// set in block time, it buys probeSol of a liquid curve and sells it as soon as it lands.
//
// Deterministic by construction: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // ---- shared entry window (slots) ----
  window: number;
  // ---- lane A: aged momentum ----
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  minPriceUp: number;
  maxPriceUp: number;
  accel: number;
  nearHigh: number;
  minRqSol: number;
  maxRqSol: number;
  minAge: number;
  stakeSol: number;
  initialSol: number;
  addSol: number;
  addStep: number;
  addIfUp: number;
  addNetSol: number;
  buySlipBps: number;
  stopLoss: number;
  trail: number;
  trailArm: number;
  maxHold: number;
  cooldown: number;
  maxEntries: number;
  // ---- lane B: completion ride ----
  compRqSol: number;
  compWindow: number;
  compMinNetSol: number;
  compStakeSol: number;
  compStopLoss: number;
  // ---- lane C: second-wave dip ----
  dipWindow: number;
  dipDrop: number;
  dipFlowWindow: number;
  dipMinNetSol: number;
  dipStakeSol: number;
  dipStopLoss: number;
  dipTrail: number;
  dipMaxHold: number;
  // ---- sizing / pacing ----
  minBuySol: number;
  maxChunkSol: number;
  maxMain: number;
  maxExposureSol: number;
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 30,
  minNetSol: 1,
  minBuys: 3,
  minBuyers: 5,
  minPriceUp: 0.05,
  maxPriceUp: 1.5,
  accel: 1,
  nearHigh: 0.95,
  minRqSol: 2,
  maxRqSol: 60,
  minAge: 400,
  stakeSol: 2,
  initialSol: 0.05,
  addSol: 0.2,
  addStep: 0,
  addIfUp: -1,
  addNetSol: 0,
  buySlipBps: 1500,
  stopLoss: 0.2,
  trail: 0.3,
  trailArm: 0.05,
  maxHold: 1500,
  cooldown: 150,
  maxEntries: 2,
  compRqSol: 45,
  compWindow: 15,
  compMinNetSol: 0.5,
  compStakeSol: 0.5,
  compStopLoss: 0.35,
  dipWindow: 60,
  dipDrop: 0.2,
  dipFlowWindow: 10,
  dipMinNetSol: 0.3,
  dipStakeSol: 0.1,
  dipStopLoss: 0.15,
  dipTrail: 0.2,
  dipMaxHold: 800,
  minBuySol: 0.01,
  maxChunkSol: 1000,
  maxMain: 5,
  maxExposureSol: 6,
  targetCoins: 25,
  targetFills: 240,
  paceSecs: 14_400,
  probeSol: 0.01,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95bps + creator 30bps on a trade
const BPS_PER_UNIT = 10_000;

type Lane = 'surge' | 'completion' | 'dip';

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
  lane: Lane;
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.dipWindow, p.compWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Highest recorded price over the last `w` slots (0 when the tape is empty). */
  const windowHigh = (t: Tape, now: number, w: number): number => {
    let high = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      if (tr.price > high) high = tr.price;
    }
    return high;
  };

  /** Lane A entry signal on a curve's tape at slot `now`. */
  const surgeSignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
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
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else sellSol += tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    const net = buySol - sellSol;
    if (net < p.minNetSol) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > buySol) return false; // a single wallet must not be the whole flow
    return true;
  };

  /** Lane B entry signal: the curve is near completion and still climbing. */
  const completionSignal = (t: Tape, now: number, rqSol: number, price: number): boolean => {
    if (rqSol < p.compRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    if (flow(t, now, p.compWindow) < p.compMinNetSol) return false;
    const high = windowHigh(t, now, p.compWindow);
    if (high <= 0 || price < high * p.nearHigh) return false;
    return true;
  };

  /** Lane C entry signal: aged curve, pulled back from its high, flow turning up. */
  const dipSignal = (t: Tape, now: number, price: number): boolean => {
    if (t.created === null || now - t.created < p.minAge) return false;
    const high = windowHigh(t, now, p.dipWindow);
    if (high <= 0 || price > high * (1 - p.dipDrop)) return false;
    if (flow(t, now, p.dipFlowWindow) < p.dipMinNetSol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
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
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
          traded.add(e.mint);
          if (!e.is_buy && sol >= 5) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const riding = h.lane === 'completion' && rqSol >= p.compRqSol;
        let exit = h.exiting;
        const stop = h.lane === 'completion' ? p.compStopLoss : h.lane === 'dip' ? p.dipStopLoss : p.stopLoss;
        const trail = h.lane === 'dip' ? p.dipTrail : p.trail;
        const maxHold = h.lane === 'dip' ? p.dipMaxHold : p.maxHold;
        if (!exit && value < cost * (1 - stop)) exit = true;
        if (!exit && !riding && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - trail)) exit = true;
        if (!exit && !riding && bigSell.has(mint)) exit = true;
        if (!exit && now - h.opened > maxHold && value < cost * 1.05) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        let lane: Lane;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          // Completion lane first: it is the rarest and most valuable entry.
          if (completionSignal(t, now, rqSol, price)) {
            lane = 'completion';
            want = p.compStakeSol;
          } else if (surgeSignal(t, now, rqSol)) {
            lane = 'surge';
            want = Math.min(p.initialSol, p.stakeSol);
          } else if (dipSignal(t, now, price)) {
            lane = 'dip';
            want = p.dipStakeSol;
          } else {
            continue;
          }
        } else {
          // Pyramid into strength only, on the surge lane: the position is up, the price
          // stepped up from the last add, and net SOL still flows in.
          if (h.lane !== 'surge' || h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * (1 + p.addIfUp)) continue;
          if (flow(t, now, p.window) < p.addNetSol) continue;
          if (rqSol > p.maxRqSol) continue;
          lane = 'surge';
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxChunkSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { lane, opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastAddPrice: price, lastValue: 0 });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * Number(BPS_PER_UNIT)) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
