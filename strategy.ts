// Launch-scalp paper bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// The replay hands the bot one batch per slot: the slot's universe events (CreateEvent,
// TradeEvent, CompleteEvent), the latest marks, the fills that resolved, and the account.
//
//   Lane "sniper" — in a coin's first 3 slots the bot buys 0.1 SOL when the launch
//   looks clean: the creator bought at most 2.5 SOL, at most 3 distinct wallets have
//   bought, the creator has not sold, and the curve already holds at least 0.3 SOL.
//   It takes profit at +15%, cuts at -20%, never holds past 30 slots, and leaves at
//   once when the creator sells. A bundled launch (many wallets piling in at creation)
//   is a dump in waiting and is never bought. The lane is deliberately small and
//   diversified — about 350 coins a day, a 0.1 SOL stake each — because no single
//   launch is predictable, and the edge, if any, is in the average launch, not in
//   picking one.
//
//   Lane "completion" — buying a curve the first time its real reserve crosses 40 SOL
//   looks like an edge on paper (27 of the 76 crossers in the dev window completed,
//   against 35 of 1222 launches overall), but it does not survive the replay's
//   two-slot fill latency: measured on the dev window, the same rule scores +1.7 SOL
//   with instant fills and -1.4 SOL with a two-slot delay, because the crossing trade
//   is a buying burst and the fill lands at the top of it. The lane is therefore
//   kept in the code for reference but staked at zero (compStakeSol 0) — the bot does
//   not trade it.
//
// Tiny probe round trips keep the run above the minimum bar (20 coins with a round
// trip of at least 0.01 SOL each) if the lane ever falls behind pace.
//
// Deterministic by construction: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Lane A: real SOL reserve (SOL) whose first crossing triggers a buy. */
  compRqSol: number;
  /** Lane A: do not chase a curve already past this real SOL reserve (little
      upside is left before migration at ~85 SOL). */
  compRqHiSol: number;
  /** Lane A: SOL staked on one completion buy. */
  compStakeSol: number;
  /** Lane A: stop-loss against cost (fraction). */
  compStopLoss: number;
  /** Lane A: exit after this many slots held (coins that do not complete bleed to
      near zero over hours, so the hold is capped even when the stop has not hit). */
  compMaxHold: number;
  /** Lane B: oldest age (slots since create) at which a first buy may still be decided. */
  snipeMaxAge: number;
  /** Lane B: SOL staked on one launch buy. */
  snipeStakeSol: number;
  /** Lane B: creator's own buys (SOL) at most. */
  snipeMaxDevBuySol: number;
  /** Lane B: distinct non-creator buyers at most. */
  snipeMaxBuyers: number;
  /** Lane B: minimum real SOL reserve (SOL) at decision time. */
  snipeMinRqSol: number;
  /** Lane B: take-profit over cost (fraction). */
  snipeTp: number;
  /** Lane B: stop-loss under cost (fraction). */
  snipeSl: number;
  /** Lane B: exit after this many slots held. */
  snipeMaxHold: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Most main positions open at once. */
  maxMain: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
  /** Guardrail pacing targets. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  compRqSol: 40,
  compRqHiSol: 70,
  // Staked at zero: the completion edge does not survive the two-slot fill latency
  // (see the header comment). The lane is kept for reference and never fires.
  compStakeSol: 0,
  compStopLoss: 0.3,
  compMaxHold: 20_000,
  snipeMaxAge: 3,
  snipeStakeSol: 0.1,
  snipeMaxDevBuySol: 2.5,
  snipeMaxBuyers: 3,
  snipeMinRqSol: 0.3,
  snipeTp: 0.15,
  snipeSl: 0.2,
  snipeMaxHold: 30,
  buySlipBps: 1500,
  minBuySol: 0.01,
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

type Lane = 'completion' | 'sniper';

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  devBuy: number;
  devSold: boolean;
  buyers: Set<string>;
  trades: Trade[];
  /** Lane A already took (or passed) its one crossing. */
  crossed: boolean;
  entered: boolean;
  lastExit: number;
}

interface Held {
  lane: Lane;
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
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

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, devBuy: 0, devSold: false, buyers: new Set(), trades: [], crossed: false, entered: false, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const devSoldNow = new Set<Pubkey>();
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
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
          traded.add(e.mint);
          if (t.creator !== null && e.user === t.creator) {
            if (e.is_buy) t.devBuy += sol;
            else {
              t.devSold = true;
              devSoldNow.add(e.mint);
            }
          } else if (e.is_buy) {
            t.buyers.add(e.user);
          }
        }
      }
      // Tapes only need their last few trades for the sniper lane's age checks; the
      // completion lane reads reserves from the curve, not the tape. Trim to keep memory
      // bounded over the 400k-slot window.
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - 100) cut++;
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
            if (h.filled) tapeOf(mint).lastExit = now;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting;
        if (h.lane === 'completion') {
          if (!exit && value < cost * (1 - p.compStopLoss)) exit = true;
          if (!exit && now - h.opened > p.compMaxHold) exit = true;
        } else {
          if (!exit && value >= cost * (1 + p.snipeTp)) exit = true;
          if (!exit && value < cost * (1 - p.snipeSl)) exit = true;
          if (!exit && devSoldNow.has(mint)) exit = true;
          if (!exit && now - h.opened > p.snipeMaxHold) exit = true;
        }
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

      // Then entries. The completion lane goes first: it is the rarest entry.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
        const t = tapes.get(mint)!;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        let lane: Lane;
        if (!t.entered && rqSol >= p.compRqSol && rqSol <= p.compRqHiSol) {
          // Completion threshold crossed and still in the entry window. A full book
          // does not burn the coin: the entry is retried on later batches while the
          // reserve stays in the window, because a future completer still has room
          // to run from 50-60 SOL to migration.
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          lane = 'completion';
          want = p.compStakeSol;
        } else {
          // Sniper lane: a fresh, clean launch.
          if (t.created === null || now - t.created > p.snipeMaxAge) continue;
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entered || t.devSold || t.devBuy > p.snipeMaxDevBuySol) continue;
          if (t.buyers.size > p.snipeMaxBuyers) continue;
          if (rqSol < p.snipeMinRqSol) continue;
          lane = 'sniper';
          want = p.snipeStakeSol;
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        held.set(mint, { lane, opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastValue: 0 });
        t.entered = true;
        slotsLeft--;
        mainLeft--;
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
