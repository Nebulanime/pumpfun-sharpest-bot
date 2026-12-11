// Pump.fun 6h paper sprint bot: breadth-first momentum entries with earned-size pyramid.
// Deterministic: decisions depend only on the replay's hello/batch/orders/slot stream.
import { runBot } from './vendor/makefun-bot.ts';

const BPS = 10_000n;
const SOL = 1_000_000_000n;

// ---- entry (breadth)
const MAX_AGE_SLOTS = 200;
const ENTRY_MIN_GAIN = 0.03;   // +3% vs create price
const ENTRY_MAX_GAIN = 0.15;   // +15% vs create price
const ENTRY_MIN_BUYERS = 5;
const ENTRY_MIN_BUY_VOL_SOL = 1.0;
const ENTRY_SIZE_SOL = 0.25;

// ---- exits
const STOP_LOSS = 0.04;        // -4% from average entry
const TP1 = 0.12;              // +12%: sell half
const TP2 = 0.25;              // +25%: sell the rest
const TRAIL_AFTER = 0.12;      // trailing armed after +12%
const TRAIL = 0.08;            // -8% from peak
const TIME_EXIT_SLOTS = 250;
const LOTTERY_SLOTS = 1500;
const LOTTERY_RESERVE_SOL = 50;
const HARVEST_RESERVE_SOL = 75;
const HARVEST_FRAC = 0.80;
const SHOCK_DROP = 0.15;       // reserve drop in one batch

// ---- adds
const ADD_SIZE_SOL = 0.25;
const ADD_MIN_PROFIT = 0.20;
const ADD_MIN_RESERVE_SOL = 30;

const sol = (x: bigint): number => Number(x) / 1e9;
const priceOf = (vq: bigint, vt: bigint): number => Number(vq) / Number(vt);

interface Meta {
  buys: number;
  buyVol: bigint;
  buyers: Set<string>;
  maxSell: bigint;
  sellVol: bigint;
  reserveOpen: bigint;
  createPrice: number;
}
interface Info {
  opened: boolean;
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  tp1: boolean;
}

const metas = new Map<string, Meta>();
const infos = new Map<string, Info>();

function getMeta(mint: string): Meta {
  let m = metas.get(mint);
  if (m === undefined) {
    m = { buys: 0, buyVol: 0n, buyers: new Set(), maxSell: 0n, sellVol: 0n, reserveOpen: 0n, createPrice: 0 };
    metas.set(mint, m);
  }
  return m;
}
function getInfo(mint: string): Info {
  let i = infos.get(mint);
  if (i === undefined) {
    i = { opened: false, entrySlot: -1, entryPrice: 0, peakPrice: 0, tp1: false };
    infos.set(mint, i);
  }
  return i;
}

await runBot({
  onHello(state) {
    // Reserve at open is carried by the CreateEvent as virtual_quote_reserves; create price is
    // derivable from the same record when we first see the mint.
    void state;
  },
  onBatch(state, batch) {
    // ---- this slot's flow, and per-mint first-seen create price
    const cur = new Map<string, { buyVol: bigint; sellVol: bigint; maxSell: bigint; vq: bigint; vt: bigint }>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const m = getMeta(e.mint);
        m.reserveOpen = BigInt(e.virtual_quote_reserves);
        m.createPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const m = getMeta(e.mint);
      const q = BigInt(e.quote_amount);
      if (e.is_buy) { m.buys += 1; m.buyVol += q; m.buyers.add(e.user); }
      else { m.sellVol += q; if (q > m.maxSell) m.maxSell = q; }
      let c = cur.get(e.mint);
      if (c === undefined) { c = { buyVol: 0n, sellVol: 0n, maxSell: 0n, vq: 0n, vt: 0n }; cur.set(e.mint, c); }
      c.vq = BigInt(e.virtual_quote_reserves);
      c.vt = BigInt(e.virtual_token_reserves);
      if (e.is_buy) c.buyVol += q;
      else { c.sellVol += q; if (q > c.maxSell) c.maxSell = q; }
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
      const price = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
      const reserveSol = sol(c.real_quote_reserves);
      const avgCost = Number(pos.cost_lamports) / Number(pos.token_amount);
      if (!info.opened) {
        info.opened = true;
        info.entrySlot = batch.slot;
        info.entryPrice = avgCost;
        info.peakPrice = price;
        info.tp1 = false;
      }
      if (price > info.peakPrice) info.peakPrice = price;
      const ratio = price / avgCost - 1;
      const cell = cur.get(mint);
      const reserveDrop = cell !== undefined ? (c.real_quote_reserves > 0n ? sol(cell.sellVol) / reserveSol : 0) : 0;

      let sellFrac = 0;
      // shock exit: a large sell print in this batch
      if (reserveSol > 0 && sol(solBig(cell?.sellVol ?? 0n)) > reserveSol * SHOCK_DROP) sellFrac = 1;
      if (ratio <= -STOP_LOSS) sellFrac = 1;
      if (info.peakPrice > 0 && price <= info.peakPrice * (1 - TRAIL) && ratio >= TRAIL_AFTER) sellFrac = 1;
      if (ratio >= TP2) sellFrac = 1;
      else if (ratio >= TP1 && !info.tp1) { info.tp1 = true; sellFrac = 0.5; }
      if (reserveSol >= HARVEST_RESERVE_SOL) sellFrac = Math.max(sellFrac, HARVEST_FRAC);
      const age = batch.slot - info.entrySlot;
      if (age >= TIME_EXIT_SLOTS && reserveSol < LOTTERY_RESERVE_SOL) sellFrac = 1;
      if (age >= LOTTERY_SLOTS) sellFrac = 1;
      void reserveDrop;

      if (sellFrac > 0 && !pendingSell.has(mint)) {
        const bps = BigInt(Math.round(sellFrac * 10000));
        let amt = sellFrac >= 1 ? pos.token_amount : (pos.token_amount * bps) / BPS;
        if (amt <= 0n) amt = pos.token_amount;
        if (amt > pos.token_amount) amt = pos.token_amount;
        orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: 2500 });
        continue;
      }

      // ---- one earned add on a proven winner
      if (!pendingBuy.has(mint) && !pendingSell.has(mint) && !c.complete) {
        const costSol = sol(pos.cost_lamports);
        const target = ENTRY_SIZE_SOL + ADD_SIZE_SOL;
        if (costSol < target * 0.98 && ratio >= ADD_MIN_PROFIT && reserveSol >= ADD_MIN_RESERVE_SOL) {
          const cap = state.maxBuyLamports(mint);
          const free = state.freeCashLamports();
          let amt = BigInt(Math.floor(ADD_SIZE_SOL * Number(SOL)));
          if (amt > cap) amt = cap;
          if (amt > free - BigInt(Math.floor(1 * Number(SOL)))) amt = free - BigInt(Math.floor(1 * Number(SOL)));
          if (amt >= BigInt(10_000_000)) orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: 2500 });
        }
      }
    }

    // ---- entries
    const openCount = state.committedPositionCount();
    if (openCount < 5 && orders.length < 16) {
      const cands: Array<{ mint: string; score: number; cap: bigint }> = [];
      for (const [mint, c] of state.curves) {
        if (c.complete || c.created_slot === null) continue;
        if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        const age = batch.slot - c.created_slot;
        if (age > MAX_AGE_SLOTS) continue;
        const m = metas.get(mint);
        if (m === undefined || m.createPrice <= 0) continue;
        if (m.buyers.size < ENTRY_MIN_BUYERS) continue;
        if (sol(m.buyVol) < ENTRY_MIN_BUY_VOL_SOL) continue;
        const price = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
        const gain = price / m.createPrice - 1;
        if (gain < ENTRY_MIN_GAIN || gain > ENTRY_MAX_GAIN) continue;
        // avoid a coin in an active dump in this very batch
        const cell = cur.get(mint);
        if (cell !== undefined && c.real_quote_reserves > 0n && sol(cell.sellVol) > sol(c.real_quote_reserves) * 0.5) continue;
        const score = sol(m.buyVol) + 0.5 * m.buyers.size + gain * 10;
        cands.push({ mint, score, cap: state.maxBuyLamports(mint) });
      }
      cands.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
      let opened = 0;
      for (const cand of cands) {
        if (opened >= 2 || openCount + opened >= 5) break;
        const free = state.freeCashLamports();
        let amt = BigInt(Math.floor(ENTRY_SIZE_SOL * Number(SOL)));
        if (amt > cand.cap) amt = cand.cap;
        if (amt > free - BigInt(Math.floor(1 * Number(SOL)))) amt = free - BigInt(Math.floor(1 * Number(SOL)));
        if (amt < BigInt(10_000_000)) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amt, max_slippage_bps: 2500 });
        opened += 1;
      }
    }

    for (const mint of [...infos.keys()]) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint)) infos.delete(mint);
    }
    return orders.slice(0, 16);
  },
});

function solBig(x: bigint): bigint { return x; }
