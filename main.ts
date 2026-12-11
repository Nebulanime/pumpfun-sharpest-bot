// Pump.fun 6h paper sprint bot: breadth-first graduation rider with earned-size adds.
// Deterministic: decisions depend only on the replay's hello/batch/orders/slot stream.
import { runBot } from './vendor/makefun-bot.ts';

const LAMP = 1_000_000_000n;

// ---- tunables (grounded in the dev window's reserve/flow distributions)
const MIN_RQ_SOL = 2.0;
const MAX_RQ_SOL = 15.0;
const MIN_TRADES = 5;
const MIN_BUYERS = 4;
const MIN_BUY_VOL_SOL = 8.0;
const RECENT_SLOTS = 300;
const MIN_RECENT_BUY_SOL = 3.0;
const GROWTH_SLOTS = 200;
const MIN_GROWTH = 0.95;
const PEAK_SLOTS = 60;
const MIN_PRICE_VS_PEAK = 0.80;
const MAX_ENTRY_SHOCK = 0.15;

const BASE_TARGET_SOL = 0.12;
const COST_PER_RQ = 0.02;
const COST_RQ_CAP = 60;
const MAX_POS_COST_SOL = 1.6;
const MAX_NEW_PER_BATCH = 2;
const MIN_ORDER_SOL = 0.012;
const CASH_RESERVE_SOL = 1.0;
const MAX_TOTAL_COST_SOL = 4.6;

const HARVEST: ReadonlyArray<readonly [number, number]> = [[45, 0.25], [55, 0.25], [65, 0.30], [75, 0.30]];
const SHOCK_SELL_FRAC = 0.60;
const SHOCK_MIN_SLOTS = 4;
const TRAIL = 0.22;
const HARD_STOP = 0.22;
const TIME_STOP_SLOTS = 4000;
const STALL_SLOTS = 3000;
const MIN_HOLD_SLOTS = 6;

const sol = (x: bigint): number => Number(x) / 1e9;
const priceOf = (vq: bigint, vt: bigint): number => Number(vq) / Number(vt);

interface SlotSummary {
  slot: number;
  rq: bigint; vq: bigint; vt: bigint;
  buyVol: bigint; sellVol: bigint; maxSell: bigint; buyers: Set<string>;
}
interface Meta {
  buys: number; sells: number; buyVol: bigint; sellVol: bigint; buyers: Set<string>;
  slots: SlotSummary[];
}
interface Info {
  entryRq: bigint; entrySlot: number; peakPrice: number; highSlot: number;
  staged: Set<number>; opened: boolean;
}

const metas = new Map<string, Meta>();
const infos = new Map<string, Info>();

function getMeta(mint: string): Meta {
  let m = metas.get(mint);
  if (m === undefined) {
    m = { buys: 0, sells: 0, buyVol: 0n, sellVol: 0n, buyers: new Set(), slots: [] };
    metas.set(mint, m);
  }
  return m;
}
function getInfo(mint: string): Info {
  let i = infos.get(mint);
  if (i === undefined) {
    i = { entryRq: 0n, entrySlot: -1, peakPrice: 0, highSlot: -1, staged: new Set(), opened: false };
    infos.set(mint, i);
  }
  return i;
}

await runBot({
  onBatch(state, batch) {
    // ---- fold this slot's events into per-mint flow analytics
    const perMint = new Map<string, SlotSummary>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const m = getMeta(e.mint);
      const q = BigInt(e.quote_amount);
      if (e.is_buy) {
        m.buys += 1; m.buyVol += q; m.buyers.add(e.user);
      } else {
        m.sells += 1; m.sellVol += q;
      }
      let s = perMint.get(e.mint);
      if (s === undefined) {
        s = { slot: batch.slot, rq: 0n, vq: 0n, vt: 0n, buyVol: 0n, sellVol: 0n, maxSell: 0n, buyers: new Set() };
        perMint.set(e.mint, s);
      }
      s.rq = BigInt(e.real_quote_reserves);
      s.vq = BigInt(e.virtual_quote_reserves);
      s.vt = BigInt(e.virtual_token_reserves);
      if (e.is_buy) { s.buyVol += q; s.buyers.add(e.user); } else { s.sellVol += q; if (q > s.maxSell) s.maxSell = q; }
    }
    for (const [mint, s] of perMint) {
      const m = getMeta(mint);
      m.slots.push(s);
      if (m.slots.length > 600) m.slots.splice(0, m.slots.length - 600);
    }

    const orders: Array<Record<string, unknown>> = [];
    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    // ---- manage open positions
    for (const [mint, pos] of state.positions) {
      const c = state.curves.get(mint);
      if (c === undefined || c.complete) { infos.delete(mint); continue; }
      const info = getInfo(mint);
      const markPrice = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
      const rqSol = sol(c.real_quote_reserves);
      const avgCost = Number(pos.cost_lamports) / Number(pos.token_amount);
      if (!info.opened) {
        info.opened = true; info.entryRq = c.real_quote_reserves; info.entrySlot = batch.slot;
        info.peakPrice = markPrice; info.highSlot = batch.slot;
      }
      if (markPrice > info.peakPrice) { info.peakPrice = markPrice; info.highSlot = batch.slot; }
      const profit = markPrice / avgCost - 1;
      const ddFromPeak = info.peakPrice > 0 ? markPrice / info.peakPrice - 1 : 0;
      const s = perMint.get(mint);
      const shockRatio = s !== undefined && rqSol > 0 ? sol(s.maxSell) / rqSol : 0;
      const shockVolRatio = s !== undefined && rqSol > 0 ? sol(s.sellVol) / rqSol : 0;

      let sellFrac = 0;
      if (batch.slot > info.entrySlot + SHOCK_MIN_SLOTS &&
          (shockRatio >= MAX_ENTRY_SHOCK || shockVolRatio >= 0.25)) {
        sellFrac = (profit <= 0 || ddFromPeak <= -0.08) ? 1 : SHOCK_SELL_FRAC;
      }
      if (ddFromPeak <= -TRAIL) sellFrac = 1;
      if (profit <= -HARD_STOP) sellFrac = 1;
      if (batch.slot - info.entrySlot >= TIME_STOP_SLOTS && rqSol < sol(info.entryRq) * 1.5) sellFrac = 1;
      if (batch.slot - info.highSlot >= STALL_SLOTS && rqSol < sol(info.entryRq) * 1.25) sellFrac = 1;
      for (const [level, frac] of HARVEST) {
        if (rqSol >= level && !info.staged.has(level)) {
          info.staged.add(level);
          if (profit > 0.05 && frac > sellFrac) sellFrac = frac;
        }
      }
      if (batch.slot - info.entrySlot <= MIN_HOLD_SLOTS && sellFrac < 1) sellFrac = 0;

      if (sellFrac > 0 && !pendingSell.has(mint)) {
        const bps = BigInt(Math.round(sellFrac * 10000));
        let amt = sellFrac >= 1 ? pos.token_amount : (pos.token_amount * bps) / 10000n;
        if (amt <= 0n || amt > pos.token_amount) amt = pos.token_amount;
        orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: 2000 });
        continue;
      }

      // ---- earned-size staged adds while the position is working
      if (!pendingBuy.has(mint) && !pendingSell.has(mint) && !c.complete) {
        const target = Math.min(MAX_POS_COST_SOL, BASE_TARGET_SOL + COST_PER_RQ * Math.min(rqSol, COST_RQ_CAP));
        const curCost = sol(pos.cost_lamports);
        if (curCost < target && profit > 0.10 && rqSol >= 6 && ddFromPeak > -0.12) {
          const cap = state.maxBuyLamports(mint);
          let amt = Math.min(sol(cap), target - curCost, sol(state.freeCashLamports()) - CASH_RESERVE_SOL);
          if (amt >= MIN_ORDER_SOL) orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amt * 1e9)), max_slippage_bps: 2000 });
        }
      }
    }

    // ---- entries: breadth with flow confirmation, ranked by strength
    const openNow = state.committedPositionCount();
    if (openNow < 5 && orders.length < 16) {
      const candidates: Array<{ mint: string; score: number; cap: bigint }> = [];
      let totalCost = 0;
      for (const [, p] of state.positions) totalCost += sol(p.cost_lamports);
      for (const [mint, c] of state.curves) {
        if (c.complete) continue;
        if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        if (c.created_slot === null) continue;
        const rq = c.real_quote_reserves;
        const rqSol = sol(rq);
        if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) continue;
        const m = metas.get(mint);
        if (m === undefined) continue;
        if (m.buys < MIN_TRADES || m.buyers.size < MIN_BUYERS || sol(m.buyVol) < MIN_BUY_VOL_SOL) continue;
        const slots = m.slots;
        if (slots.length < 2) continue;
        // recent buy pressure
        let recentBuy = 0n;
        for (let i = slots.length - 1; i >= 0; i--) {
          if (batch.slot - slots[i].slot > RECENT_SLOTS) break;
          recentBuy += slots[i].buyVol;
        }
        if (sol(recentBuy) < MIN_RECENT_BUY_SOL) continue;
        // growth since ~GROWTH_SLOTS ago
        let oldPrice = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
        for (let i = slots.length - 1; i >= 0; i--) {
          if (batch.slot - slots[i].slot > GROWTH_SLOTS) { oldPrice = priceOf(slots[i].vq, slots[i].vt); break; }
        }
        const price = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
        const growth = oldPrice > 0 ? price / oldPrice : 1;
        if (growth < MIN_GROWTH) continue;
        // not already dumped off its recent high
        let peak = 0;
        for (let i = slots.length - 1; i >= 0 && batch.slot - slots[i].slot <= PEAK_SLOTS; i--) {
          const p = priceOf(slots[i].vq, slots[i].vt);
          if (p > peak) peak = p;
        }
        if (peak > 0 && price < peak * MIN_PRICE_VS_PEAK) continue;
        const last = slots[slots.length - 1];
        if (rqSol > 0 && sol(last.maxSell) / rqSol > MAX_ENTRY_SHOCK) continue;
        const drop = peak > 0 ? 1 - price / peak : 0;
        const score = sol(m.buyVol) + 0.5 * m.buyers.size + growth * 5 - drop * 10;
        candidates.push({ mint, score, cap: state.maxBuyLamports(mint) });
      }
      candidates.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
      let opened = 0;
      for (const cand of candidates) {
        if (opened >= MAX_NEW_PER_BATCH) break;
        if (openNow + opened >= 5) break;
        if (totalCost >= MAX_TOTAL_COST_SOL) break;
        let amt = Math.min(sol(cand.cap), BASE_TARGET_SOL, sol(state.freeCashLamports()) - CASH_RESERVE_SOL);
        if (amt < MIN_ORDER_SOL) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: BigInt(Math.floor(amt * 1e9)), max_slippage_bps: 2000 });
        totalCost += amt;
        opened += 1;
      }
    }

    // drop position info for mints no longer held and with nothing pending
    for (const mint of [...infos.keys()]) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint)) infos.delete(mint);
    }
    return orders.slice(0, 16);
  },
});
