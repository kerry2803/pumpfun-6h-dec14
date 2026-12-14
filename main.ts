// Settled-launch rider + adaptive breakout sleeve (pump.fun 6H paper sprint).
//
// Sleeve A only buys launches that survived a settle window with deep real SOL
// reserves, many distinct buyers and intact price structure. Sleeve B takes
// smaller breakout-velocity entries while buy flow is hot, plus dip-reversion
// entries on settled coins that retraced hard with buyers returning. A hard
// entry budget (28) stops churn: in sweeps, unlimited re-entry bled fees and
// adverse selection, while a capped budget kept the good early selectivity.
// A quota relaxer widens gates late in the window so the >=20-mint guardrail
// is met even in a quiet final window. Exits: half take-profit, trailing stop,
// hard stop, stale/time stop. Deterministic: no clock, no randomness.
import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const P = {
  settleSlots: 600, minRealSol: 45, minTrades: 100, minBuyers: 50,
  stakeA: 0.25, stakeB: 0.06, tp1: 0.3, trail: 0.15, trailArm: 1.15,
  stop: 0.12, timeStopSlots: 3000, momMin: 0, maxA: 3, maxB: 2,
  slipBps: 2500, maxEntries: 28,
};

interface Mint {
  created: number; trades: number; buyers: Set<string>;
  peakPrice: number; priceHist: { slot: number; price: number }[];
  lastSlot: number; recent: { slot: number; buy: boolean; sol: number }[];
}
interface Held { sleeve: 'A' | 'B'; entrySlot: number; peakVal: number; tookProfit: boolean; exiting?: boolean }

const SOL = 1e9;
const mints = new Map<string, Mint>();
const held = new Map<string, Held>();
const boughtMints = new Set<string>();
let firstSlot = -1;
const priceOf = (vq: bigint, vt: bigint) => (vt === 0n ? 0 : Number(vq) / Number(vt));

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const elapsed = batch.slot - firstSlot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();
    const pendingMints = new Set<string>();
    for (const pnd of state.pending.values()) pendingMints.add(pnd.order.mint);

    for (const e of batch.events) {
      touched.add(e.mint);
      let m = mints.get(e.mint);
      if (!m) {
        m = { created: e.slot, trades: 0, buyers: new Set(), peakPrice: 0, priceHist: [], lastSlot: e.slot, recent: [] };
        mints.set(e.mint, m);
      }
      if (e.event === 'TradeEvent') {
        m.trades++; m.lastSlot = e.slot;
        const sol = Number(e.sol_amount) / SOL;
        if (e.is_buy && m.buyers.size < 400) m.buyers.add(e.user);
        m.recent.push({ slot: e.slot, buy: e.is_buy, sol });
        if (m.recent.length > 60) m.recent.shift();
        const pr = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (pr > m.peakPrice) m.peakPrice = pr;
        const last = m.priceHist[m.priceHist.length - 1];
        if (!last || e.slot - last.slot >= 25) {
          m.priceHist.push({ slot: e.slot, price: pr });
          if (m.priceHist.length > 80) m.priceHist.shift();
        }
      }
    }
    if (batch.seq % 4000 === 3999) {
      for (const [k, m] of mints) if (!held.has(k) && batch.slot - m.lastSlot > 9000) mints.delete(k);
    }

    // ---- exits ----
    for (const [mint, pos] of state.positions) {
      if (pendingMints.has(mint)) continue;
      let h = held.get(mint);
      if (h?.exiting) continue;
      if (!h) { h = { sleeve: 'A', entrySlot: batch.slot, peakVal: 0, tookProfit: false }; held.set(mint, h); }
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const tokens = Number(pos.token_amount);
      const gross = (tokens * Number(curve.virtual_quote_reserves)) / (Number(curve.virtual_token_reserves) + tokens);
      const cost = Number(pos.cost_lamports);
      if (gross > h.peakVal) h.peakVal = gross;
      const ret = cost > 0 ? gross / cost - 1 : 0;
      const m = mints.get(mint);
      const stale = m ? batch.slot - m.lastSlot > 1500 : false;
      let sellFrac = 0;
      if (!h.tookProfit && ret >= P.tp1) { sellFrac = 0.5; h.tookProfit = true; }
      else if (ret <= -P.stop) sellFrac = 1;
      else if (h.peakVal > cost * P.trailArm && gross < h.peakVal * (1 - P.trail)) sellFrac = 1;
      else if (batch.slot - h.entrySlot > P.timeStopSlots) sellFrac = 1;
      else if (stale && ret < 0.1) sellFrac = 1;
      if (sellFrac > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
        const amt = sellFrac >= 1 ? pos.token_amount : (pos.token_amount * 50n) / 100n;
        if (amt > 0n) orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: 5000 });
        if (sellFrac >= 1) h.exiting = true;
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) held.delete(mint);
    }

    // ---- entries ----
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slotsFree <= 0 || boughtMints.size >= P.maxEntries) return orders;
    let countA = 0, countB = 0;
    for (const h of held.values()) (h.sleeve === 'A' ? countA++ : countB++);
    const relax = boughtMints.size < 20 && elapsed > 30000 ? 0.45
      : boughtMints.size < 14 && elapsed > 18000 ? 0.65
      : boughtMints.size < 8 && elapsed > 9000 ? 0.8 : 1;

    interface Cand { mint: string; sleeve: 'A' | 'B'; score: number; stake: number }
    const cands: Cand[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || held.has(mint) || pendingMints.has(mint) || boughtMints.has(mint)) continue;
      const m = mints.get(mint);
      const curve = state.curves.get(mint);
      if (!m || !curve || curve.complete) continue;
      const age = batch.slot - m.created;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || m.peakPrice <= 0) continue;
      const drawFromPeak = price / m.peakPrice - 1;
      let mom = 0;
      for (let i = m.priceHist.length - 1; i >= 0; i--) {
        if (batch.slot - m.priceHist[i].slot >= 400) { mom = price / m.priceHist[i].price - 1; break; }
      }
      let rBuy = 0, rSell = 0;
      for (const r of m.recent) if (batch.slot - r.slot <= 300) (r.buy ? (rBuy += r.sol) : (rSell += r.sol));
      const flow = rBuy - rSell;

      if (age >= P.settleSlots * relax && realSol >= P.minRealSol * relax &&
          m.trades >= P.minTrades * relax && m.buyers.size >= P.minBuyers * relax &&
          drawFromPeak > -0.45 && mom >= P.momMin && flow > -0.5 && batch.slot - m.lastSlot <= 40) {
        const score = Math.log1p(realSol) + Math.log1p(m.buyers.size) * 0.7 + mom * 2 + Math.min(flow, 5) * 0.15 - Math.abs(drawFromPeak);
        cands.push({ mint, sleeve: 'A', score, stake: P.stakeA });
        continue;
      }
      if (age >= 60 && realSol >= 2.5 * relax && m.trades >= 15) {
        if (mom > 0.35 && flow > 1 && drawFromPeak > -0.2) {
          cands.push({ mint, sleeve: 'B', score: mom + Math.min(flow, 5) * 0.1, stake: P.stakeB });
        } else if (age >= P.settleSlots && drawFromPeak < -0.35 && drawFromPeak > -0.7 &&
                   flow > 0.3 && realSol >= P.minRealSol * 0.7) {
          cands.push({ mint, sleeve: 'B', score: -drawFromPeak + Math.min(flow, 5) * 0.1, stake: P.stakeB });
        }
      }
    }
    cands.sort((a, b) => b.score - a.score);
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    for (const c of cands) {
      if (boughtMints.size >= P.maxEntries) break;
      if (slotsFree <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (c.sleeve === 'A' && countA >= P.maxA) continue;
      if (c.sleeve === 'B' && countB >= P.maxB) continue;
      const cap = state.maxBuyLamports(c.mint);
      let amt = BigInt(Math.round(c.stake * SOL));
      if (amt > cap) amt = cap;
      if (amt < 20_000_000n) continue;
      // Capital guard: never let a buy take free cash under a 1 SOL reserve.
      if (free < amt + tx + 1_000_000_000n) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: amt, max_slippage_bps: P.slipBps });
      held.set(c.mint, { sleeve: c.sleeve, entrySlot: batch.slot, peakVal: 0, tookProfit: false });
      boughtMints.add(c.mint);
      free -= amt + tx; slotsFree--;
      if (c.sleeve === 'A') countA++; else countB++;
    }
    return orders;
  },
});
