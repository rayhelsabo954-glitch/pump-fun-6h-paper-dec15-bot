// Deterministic pump.fun paper-trading bot.
//
// Idea: most launches die, a few run hard. So this bot only buys older coins
// that already hold real SOL and show broad, accelerating buy flow, takes one
// fixed-size ticket per coin (adding into strength tested badly: it buys the
// top), and exits on a take-profit, a stop, a trailing stop, fading flow, a
// creator dump, or a time limit. Few, skewed bets suit a top-10 payout.
// Small "probe" round trips late in the window keep the entry above the
// 20-coin guardrail if the main strategy has been too selective.
// No clock, no randomness, no network: decisions are a pure function of the
// batch stream (block times and slots come from the events themselves).

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  windowSlots: number;
  minAgeSlots: number;
  maxAgeSlots: number;
  minRealSol: number;
  maxRealSol: number;
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  maxSellShare: number;
  minPriceUp: number;
  maxPriceUp: number;
  nearHigh: number;
  maxBuyerShare: number;
  initialSol: number;
  addSol: number;
  addEverySlots: number;
  maxInvestedSol: number;
  maxExposureSol: number;
  maxMain: number;
  stopLoss: number;
  takeProfit: number;
  trailArm: number;
  trailDrop: number;
  maxHoldSlots: number;
  hardHoldSlots: number;
  cooldownSlots: number;
  maxEntriesPerCoin: number;
  buySlipBps: number;
  probeSol: number;
  targetCoins: number;
  noNewAfterSec: number;
  flattenAfterSec: number;
}

export const DEFAULT_PARAMS: Params = {
  windowSlots: 75,
  minAgeSlots: 1500,
  maxAgeSlots: 30000,
  minRealSol: 20,
  maxRealSol: 72,
  minNetSol: 0.8,
  minBuys: 4,
  minBuyers: 3,
  maxSellShare: 0.45,
  minPriceUp: 0.03,
  maxPriceUp: 0.9,
  nearHigh: 0.92,
  maxBuyerShare: 0.7,
  initialSol: 0.25,
  addSol: 0.15,
  addEverySlots: 12,
  maxInvestedSol: 0.25,
  maxExposureSol: 1.0,
  maxMain: 3,
  stopLoss: 0.12,
  takeProfit: 0.45,
  trailArm: 0.2,
  trailDrop: 0.25,
  maxHoldSlots: 2500,
  hardHoldSlots: 7000,
  cooldownSlots: 400,
  maxEntriesPerCoin: 2,
  buySlipBps: 1200,
  probeSol: 0.015,
  targetCoins: 26,
  noNewAfterSec: 5.45 * 3600,
  flattenAfterSec: 5.8 * 3600,
};

const SOL = 1e9;
const FEE_SHARE = 0.0125; // protocol + creator fallback, for valuation only

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Book {
  createdSlot: number | null;
  creator: string | null;
  ticks: Tick[];
  entries: number;
  coolUntil: number;
  creatorSoldAt: number;
}

interface Held {
  openedSlot: number;
  invested: number; // SOL sent in buys (curve fees included, tx fees not)
  peakValue: number;
  lastBuySlot: number;
  exiting: boolean;
  probe: boolean;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

/** What selling `tokens` now would roughly return, in SOL, fees deducted. */
function closeValueSol(state: BotState, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens === 0n) return 0;
  const t = Number(tokens);
  const gross = (t * Number(curve.virtual_quote_reserves)) / (Number(curve.virtual_token_reserves) + t);
  const tx = Number(state.txFeeLamports());
  return Math.max(0, (gross * (1 - FEE_SHARE) - tx) / SOL);
}

export function createBot(p: Params = DEFAULT_PARAMS): Bot {
  const books = new Map<Pubkey, Book>();
  const held = new Map<Pubkey, Held>();
  const boughtCoins = new Set<Pubkey>();
  const roundTripped = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;

  const bookOf = (mint: Pubkey): Book => {
    let b = books.get(mint);
    if (!b) {
      b = { createdSlot: null, creator: null, ticks: [], entries: 0, coolUntil: -1, creatorSoldAt: -1 };
      books.set(mint, b);
    }
    return b;
  };

  const elapsedSec = (): number =>
    firstBlockTime !== null && lastBlockTime !== null ? lastBlockTime - firstBlockTime : 0;

  interface Flow {
    net: number;
    buys: number;
    buyers: number;
    sellShare: number;
    priceUp: number;
    nearHigh: number;
    topBuyerShare: number;
    lastPrice: number;
  }

  const flowOf = (b: Book, nowSlot: number): Flow | null => {
    const from = nowSlot - p.windowSlots;
    let net = 0;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let firstPrice = 0;
    let high = 0;
    let lastPrice = 0;
    const perBuyer = new Map<string, number>();
    for (const t of b.ticks) {
      if (t.slot < from) continue;
      if (firstPrice === 0) firstPrice = t.price;
      if (t.price > high) high = t.price;
      lastPrice = t.price;
      if (t.buy) {
        net += t.sol;
        buySol += t.sol;
        buys += 1;
        perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
      } else {
        net -= t.sol;
        sellSol += t.sol;
      }
    }
    if (buys === 0 || firstPrice === 0 || lastPrice === 0) return null;
    let top = 0;
    for (const v of perBuyer.values()) if (v > top) top = v;
    return {
      net,
      buys,
      buyers: perBuyer.size,
      sellShare: buySol + sellSol > 0 ? sellSol / (buySol + sellSol) : 1,
      priceUp: lastPrice / firstPrice - 1,
      nearHigh: high > 0 ? lastPrice / high : 0,
      topBuyerShare: buySol > 0 ? top / buySol : 1,
      lastPrice,
    };
  };

  const signalOk = (b: Book, nowSlot: number, realSol: number): boolean => {
    if (b.createdSlot === null) return false;
    const age = nowSlot - b.createdSlot;
    if (age < p.minAgeSlots || age > p.maxAgeSlots) return false;
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    if (b.creatorSoldAt >= 0 && nowSlot - b.creatorSoldAt < p.windowSlots) return false;
    const f = flowOf(b, nowSlot);
    if (!f) return false;
    return (
      f.net >= p.minNetSol &&
      f.buys >= p.minBuys &&
      f.buyers >= p.minBuyers &&
      f.sellShare <= p.maxSellShare &&
      f.priceUp >= p.minPriceUp &&
      f.priceUp <= p.maxPriceUp &&
      f.nearHigh >= p.nearHigh &&
      f.topBuyerShare <= p.maxBuyerShare
    );
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      // Fold this batch into our books and clock.
      for (const e of batch.events) {
        if (e.block_time !== null && e.block_time !== undefined) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          lastBlockTime = e.block_time;
        }
        const b = bookOf(e.mint);
        if (e.event === 'CreateEvent') {
          b.createdSlot = e.slot;
          b.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const sol = Number(BigInt(e.sol_amount)) / SOL;
          b.ticks.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          });
          if (!e.is_buy && b.creator !== null && e.user === b.creator && sol >= 0.3) {
            b.creatorSoldAt = e.slot;
          }
          // Prune ticks far outside the flow window (keep a little history).
          const cutoff = now - p.windowSlots * 4;
          while (b.ticks.length > 0 && b.ticks[0]!.slot < cutoff) b.ticks.shift();
        }
      }
      // Track fills: round trips, invested amounts, failed exits.
      for (const f of batch.fills) {
        const h = held.get(f.mint);
        if (f.status === 'filled' && f.side === 'buy' && !f.client_id.startsWith('_')) {
          boughtCoins.add(f.mint);
          if (h) h.invested += Number(BigInt(f.quote_lamports)) / SOL;
        }
        if (f.status === 'filled' && f.side === 'sell') {
          if (boughtCoins.has(f.mint)) roundTripped.add(f.mint);
          if (h && !state.positions.has(f.mint)) held.delete(f.mint);
        }
        if (f.status !== 'filled' && f.side === 'sell' && h) h.exiting = false;
        if (f.status !== 'filled' && f.side === 'buy' && h && h.invested === 0 && !state.positions.has(f.mint)) {
          held.delete(f.mint);
        }
      }
      // Drop bookkeeping for positions the replay closed itself.
      for (const mint of [...held.keys()]) {
        const h = held.get(mint)!;
        const pending = [...state.pending.values()].some((o) => o.order.mint === mint);
        if (!state.positions.has(mint) && !pending && h.invested > 0) held.delete(mint);
      }

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const pendingMints = new Set<Pubkey>();
      for (const o of state.pending.values()) pendingMints.add(o.order.mint);
      const elapsed = elapsedSec();
      const flattening = elapsed >= p.flattenAfterSec;

      // --- Exits first: they free position slots and cash. ---
      for (const [mint, pos] of state.positions) {
        if (orders.length >= maxOrders) break;
        if (pendingMints.has(mint)) continue;
        const h = held.get(mint);
        const value = closeValueSol(state, mint, pos.token_amount);
        const cost = Number(pos.cost_lamports) / SOL;
        if (!h) {
          // A position we have no record of (should not happen): sell it.
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
          continue;
        }
        if (value > h.peakValue) h.peakValue = value;
        const b = books.get(mint);
        const age = now - h.openedSlot;
        const creatorDumped = b !== undefined && b.creatorSoldAt >= h.openedSlot;
        const f = b ? flowOf(b, now) : null;
        const fading = f !== null && f.net < -0.8 && value < cost * 1.1;
        const shouldSell =
          flattening ||
          h.probe ||
          creatorDumped ||
          fading ||
          (cost > 0 && value <= cost * (1 - p.stopLoss)) ||
          (cost > 0 && value >= cost * (1 + p.takeProfit)) ||
          (h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trailDrop)) ||
          (age >= p.maxHoldSlots && value < cost * 1.1) ||
          age >= p.hardHoldSlots;
        if (shouldSell && !h.exiting) {
          h.exiting = true;
          if (b) b.coolUntil = now + p.cooldownSlots;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        }
      }

      if (flattening || elapsed >= p.noNewAfterSec) return orders;

      // --- Exposure and slot accounting. ---
      let exposure = 0;
      let mainOpen = 0;
      for (const h of held.values()) {
        exposure += h.invested;
        if (!h.probe) mainOpen += 1;
      }
      let freeCash = Number(state.freeCashLamports()) / SOL;
      const txSol = Number(state.txFeeLamports()) / SOL;

      // --- Adds: only into positions that are winning. ---
      for (const [mint, pos] of state.positions) {
        if (orders.length >= maxOrders) break;
        const h = held.get(mint);
        if (!h || h.probe || h.exiting || pendingMints.has(mint)) continue;
        if (now - h.lastBuySlot < p.addEverySlots) continue;
        if (h.invested >= p.maxInvestedSol || exposure >= p.maxExposureSol) continue;
        const cost = Number(pos.cost_lamports) / SOL;
        const value = closeValueSol(state, mint, pos.token_amount);
        if (cost <= 0 || value < cost * 1.02) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol > p.maxRealSol) continue;
        const b = books.get(mint);
        const f = b ? flowOf(b, now) : null;
        if (!f || f.net <= 0 || f.nearHigh < 0.9) continue;
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const amount = Math.min(p.addSol, cap, p.maxInvestedSol - h.invested, p.maxExposureSol - exposure);
        if (amount < 0.012 || freeCash < amount + txSol) continue;
        h.lastBuySlot = now;
        exposure += amount;
        freeCash -= amount + txSol;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * SOL)),
          max_slippage_bps: p.buySlipBps,
        });
      }

      // --- New entries, strongest flow first among this batch's coins. ---
      const touched = new Set<Pubkey>();
      for (const e of batch.events) touched.add(e.mint);
      const candidates: { mint: Pubkey; net: number; realSol: number }[] = [];
      for (const mint of touched) {
        if (held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
        const b = books.get(mint);
        const curve = state.curves.get(mint);
        if (!b || !curve || curve.complete) continue;
        if (b.entries >= p.maxEntriesPerCoin || now < b.coolUntil) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (!signalOk(b, now, realSol)) continue;
        const f = flowOf(b, now);
        candidates.push({ mint, net: f ? f.net : 0, realSol });
      }
      candidates.sort((a, b2) => b2.net - a.net);
      for (const c of candidates) {
        if (orders.length >= maxOrders) break;
        if (mainOpen >= p.maxMain || exposure >= p.maxExposureSol) break;
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
        const cap = Number(state.maxBuyLamports(c.mint)) / SOL;
        const amount = Math.min(p.initialSol, cap);
        if (amount < 0.012 || freeCash < amount + txSol) continue;
        const b = bookOf(c.mint);
        b.entries += 1;
        held.set(c.mint, {
          openedSlot: now,
          invested: 0,
          peakValue: 0,
          lastBuySlot: now,
          exiting: false,
          probe: false,
        });
        mainOpen += 1;
        exposure += amount;
        freeCash -= amount + txSol;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.floor(amount * SOL)),
          max_slippage_bps: p.buySlipBps,
        });
      }

      // --- Guardrail probes: pace round trips toward the target. ---
      const expectedByNow = p.targetCoins * Math.min(1, elapsed / (5 * 3600));
      const behind = roundTripped.size + held.size < expectedByNow;
      if (behind && elapsed > 1800 && orders.length < maxOrders) {
        for (const mint of touched) {
          if (orders.length >= maxOrders) break;
          if (held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
          if (roundTripped.has(mint) || boughtCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const realSol = Number(curve.real_quote_reserves) / SOL;
          if (realSol < 2) continue;
          if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
          const cap = Number(state.maxBuyLamports(mint)) / SOL;
          const amount = Math.min(p.probeSol, cap);
          if (amount < 0.012 || freeCash < amount + txSol) continue;
          held.set(mint, {
            openedSlot: now,
            invested: 0,
            peakValue: 0,
            lastBuySlot: now,
            exiting: false,
            probe: true,
          });
          freeCash -= amount + txSol;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amount * SOL)),
            max_slippage_bps: 3000,
          });
          break; // one probe at a time
        }
      }

      return orders;
    },
  };
}
