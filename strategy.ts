// Deterministic ensemble paper bot for the pumpfun-replay harness.
//
// The harness sends a hello, then one batch per slot; we answer each batch
// with orders. Three sleeves share the same rug filters:
//   climb - coins whose real reserve already climbed to 40-85 SOL with a
//           broad buyer base; the main risk, 0.5 SOL tickets.
//   crowd - older coins with heavy, one-sided crowd buying; small tickets,
//           wide take-profit, trailing exit once well in profit.
//   sweep - brand-new coins with early buy dominance; tiny tickets, fast
//           exits, mainly breadth for the 20-coin guardrail.
// A probe backstop (0.011 SOL, sold on landing) keeps the round-trip pace
// if the sleeves are quiet. No clock, no randomness, no network, no env:
// every decision is a pure function of the batches seen so far.
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const sol = (x: number): bigint => BigInt(Math.round(x * 1e9));

type Sleeve = 'climb' | 'crowd' | 'sweep' | 'probe';

interface Coin {
  creator: string | null;
  createdSlot: number | null;
  createPrice: number; // virtual quote/token at creation, 0 if unseen
  buyers: Set<string>;
  trades: number;
  buyCount: number;
  sellCount: number;
  buySol: bigint;
  sellSol: bigint;
  creatorSold: boolean;
  creatorLaunchBuy: bigint; // creator buys in the creation slot
  recentBuys: { slot: number; user: string; sol: bigint }[];
  danger: boolean; // a rug signal fired in the current batch
}

interface Held {
  sleeve: Sleeve;
  entrySlot: number;
  peakRatio: number;
  selling: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pendingMeta = new Map<string, { mint: string; sleeve: Sleeve }>();
const attempted = new Set<string>(); // no re-entry, ever
const finishedCoins = new Set<string>();
let orderSeq = 0;
let firstSlot = -1;
let sweepTrips = 0;
let probeTrips = 0;

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      creator: null, createdSlot: null, createPrice: 0, buyers: new Set(),
      trades: 0, buyCount: 0, sellCount: 0, buySol: 0n, sellSol: 0n,
      creatorSold: false, creatorLaunchBuy: 0n, recentBuys: [], danger: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

// Mark-to-market value of a holding over its all-in cost.
function ratioOf(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  if (!pos || pos.cost_lamports === 0n) return 1;
  const value = priceOf(state, mint) * Number(pos.token_amount);
  return value / Number(pos.cost_lamports);
}

function equityLamports(state: BotState): number {
  let eq = Number(state.cash);
  for (const [mint, pos] of state.positions) {
    eq += priceOf(state, mint) * Number(pos.token_amount);
  }
  return eq;
}

function exposureLamports(state: BotState): bigint {
  let total = 0n;
  for (const pos of state.positions.values()) total += pos.cost_lamports;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') total += BigInt(p.order.quote_lamports);
  }
  return total;
}

function openSleeve(sleeve: Sleeve): number {
  let n = 0;
  for (const h of held.values()) if (h.sleeve === sleeve && !h.selling) n++;
  for (const p of pendingMeta.values()) if (p.sleeve === sleeve) n++;
  return n;
}

// Shared rug filters: a creator who already sold, a creator who loaded up
// in the launch slot, or lifetime sells above half of lifetime buys.
function ruggy(c: Coin): boolean {
  if (c.creatorSold) return true;
  if (c.creatorLaunchBuy > sol(2.5)) return true;
  if (c.buySol > 0n && c.sellSol * 2n > c.buySol) return true;
  return false;
}

function ingest(state: BotState, batch: Batch): string[] {
  const touched: string[] = [];
  for (const c of coins.values()) c.danger = false;
  for (const e of batch.events) {
    const c = coin(e.mint);
    if (e.event === 'CreateEvent') {
      c.creator = e.creator;
      c.createdSlot = e.slot;
      if (BigInt(e.virtual_token_reserves) > 0n) {
        c.createPrice = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
      }
      continue;
    }
    if (e.event !== 'TradeEvent') continue;
    const amount = BigInt(e.sol_amount);
    c.trades++;
    if (c.creator === null) c.creator = e.creator;
    if (e.is_buy) {
      c.buyCount++;
      c.buySol += amount;
      if (e.user !== c.creator) c.buyers.add(e.user);
      if (e.user === c.creator && e.slot === c.createdSlot) c.creatorLaunchBuy += amount;
      c.recentBuys.push({ slot: e.slot, user: e.user, sol: amount });
    } else {
      c.sellCount++;
      c.sellSol += amount;
      if (e.user === c.creator) {
        c.creatorSold = true;
        c.danger = true;
      }
      // One sell taking 30%+ of the real reserve is an exit signal.
      const reserve = BigInt(e.real_sol_reserves);
      if (reserve > 0n && amount * 10n >= reserve * 3n) c.danger = true;
    }
    touched.push(e.mint);
  }
  // Prune the fresh-buy window only for coins touched this batch.
  for (const mint of touched) {
    const c = coin(mint);
    while (c.recentBuys.length > 0 && c.recentBuys[0].slot < batch.slot - 120) {
      c.recentBuys.shift();
    }
  }
  void state;
  return touched;
}

function settleFills(batch: Batch): void {
  for (const f of batch.fills) {
    const meta = pendingMeta.get(f.client_id);
    if (meta) {
      pendingMeta.delete(f.client_id);
      if (f.status === 'filled' && f.side === 'buy') {
        held.set(f.mint, { sleeve: meta.sleeve, entrySlot: f.slot, peakRatio: 1, selling: false });
      }
    } else if (f.side === 'sell' && f.status === 'filled') {
      held.delete(f.mint);
      finishedCoins.add(f.mint);
    }
  }
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, h] of held) {
    const pos = state.positions.get(mint);
    if (!pos || h.selling) continue;
    const curve = state.curves.get(mint);
    if (curve?.complete) continue; // the harness closes completed curves
    const ratio = ratioOf(state, mint);
    if (ratio > h.peakRatio) h.peakRatio = ratio;
    const age = batch.slot - h.entrySlot;
    const c = coin(mint);
    let leave = c.danger;
    if (h.sleeve === 'probe') {
      leave = true; // sold on landing
    } else if (h.sleeve === 'climb') {
      if (ratio >= 1.15 || ratio <= 0.8) leave = true;
      if (age >= 600 && ratio < 1.25) leave = true; // stretched while up 25%+
      if (age >= 1800) leave = true;
    } else if (h.sleeve === 'crowd') {
      if (ratio >= 1.35 || ratio <= 0.82) leave = true;
      if (h.peakRatio >= 1.5 && ratio <= 1 + (h.peakRatio - 1) * 0.7) leave = true;
      if (age >= 400 && ratio < 1.05) leave = true; // stale
      if (age >= 1200) leave = true;
    } else {
      if (ratio >= 1.12 || ratio <= 0.82 || age >= 15) leave = true;
    }
    if (leave) {
      h.selling = true;
      orders.push({
        side: 'sell', mint, token_amount: pos.token_amount,
        max_slippage_bps: 2000, client_id: `s${++orderSeq}`,
      });
    }
  }
  return orders;
}

interface Candidate { mint: string; sleeve: Sleeve; ticket: bigint; rank: number }

function candidates(state: BotState, batch: Batch, touched: string[]): Candidate[] {
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const mint of touched) {
    if (seen.has(mint)) continue;
    seen.add(mint);
    if (attempted.has(mint) || held.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const c = coin(mint);
    if (ruggy(c)) continue;
    const reserve = curve.real_quote_reserves;
    const age = c.createdSlot === null ? null : batch.slot - c.createdSlot;

    // Climb: reserve already 40-85 SOL, at least 5 distinct outside buyers.
    if (reserve >= sol(40) && reserve <= sol(85) && c.buyers.size >= 8) {
      out.push({ mint, sleeve: 'climb', ticket: sol(0.5), rank: 0 });
      continue;
    }
    // Crowd: seasoned coin, many buyers, sells rare, price up but not
    // exhausted, and fresh money still arriving from many wallets.
    if (age !== null && age >= 40 && age <= 1200 && c.buyers.size >= 45 &&
        c.trades >= 70 && c.buyCount > 0 && c.sellCount * 4 <= c.buyCount &&
        reserve >= sol(8) && c.createPrice > 0) {
      const multiple = priceOf(state, mint) / c.createPrice;
      if (multiple >= 1.15 && multiple <= 2.2) {
        let fresh = 0n;
        const wallets = new Set<string>();
        for (const b of c.recentBuys) {
          if (b.user !== c.creator) { fresh += b.sol; wallets.add(b.user); }
        }
        if (fresh >= sol(1.5) && wallets.size >= 12) {
          out.push({ mint, sleeve: 'crowd', ticket: c.buyers.size >= 80 ? sol(0.08) : sol(0.05), rank: 1 });
          continue;
        }
      }
    }
    // Sweep: newborn coin, buys dominating sells at least 1.5 to 1.
    if (age !== null && age <= 40 && reserve >= sol(3) && c.buyers.size >= 5 &&
        c.buySol * 2n >= c.sellSol * 3n && sweepTrips < 25 && openSleeve('sweep') < 3) {
      out.push({ mint, sleeve: 'sweep', ticket: sol(0.02), rank: 2 });
      continue;
    }
    // Probe: breadth backstop, only while the round-trip pace is behind.
    const elapsed = batch.slot - firstSlot;
    const paceTarget = Math.min(24, Math.floor((elapsed / 40000) * 24));
    const done = finishedCoins.size + held.size;
    if (probeTrips < 12 && elapsed > 6000 && done < paceTarget &&
        reserve >= sol(1) && c.buyers.size >= 3) {
      out.push({ mint, sleeve: 'probe', ticket: sol(0.011), rank: 3 });
    }
  }
  out.sort((a, b) => a.rank - b.rank || (a.mint < b.mint ? -1 : 1));
  return out;
}

export function decide(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  settleFills(batch);
  const touched = ingest(state, batch);
  const orders = exitOrders(state, batch);

  const equity = equityLamports(state);
  const riskOn = equity >= Number(sol(9.45));
  const scale = equity < Number(sol(9.7)) ? 0.5 : 1;
  let committed = state.committedPositionCount();
  let exposure = exposureLamports(state);
  const maxOpen = state.hello.caps.max_open_positions;

  for (const cand of candidates(state, batch, touched)) {
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    if (committed >= maxOpen) break;
    if (cand.sleeve !== 'probe' && !riskOn) continue;
    if (cand.sleeve === 'sweep' && openSleeve('sweep') >= 3) continue;
    let ticket = BigInt(Math.round(Number(cand.ticket) * scale));
    const cap = (state.maxBuyLamports(cand.mint) * 98n) / 100n;
    if (ticket > cap) ticket = cap;
    if (ticket < sol(0.0105)) continue; // must clear the 0.01 round-trip bar
    if (exposure + ticket > sol(5)) continue;
    if (ticket + state.txFeeLamports() > state.freeCashLamports()) continue;
    const id = `b${++orderSeq}`;
    pendingMeta.set(id, { mint: cand.mint, sleeve: cand.sleeve });
    attempted.add(cand.mint);
    if (cand.sleeve === 'sweep') sweepTrips++;
    if (cand.sleeve === 'probe') probeTrips++;
    committed++;
    exposure += ticket;
    orders.push({
      side: 'buy', mint: cand.mint, quote_lamports: ticket,
      max_slippage_bps: 1000, client_id: id,
    });
  }
  return orders;
}

export { SOL };
