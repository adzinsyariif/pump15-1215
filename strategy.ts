// Selective early-momentum scalper for the pump.fun 6h paper replay.
//
// Idea: most new bonding curves bleed out, so the bot sits in cash by default and only
// buys a young curve that already shows real SOL in the reserve, many distinct buyers,
// buy-dominated recent flow and a firm but not parabolic price rise. Positions are
// small (the harness caps one batch's buys at 1% of the real reserve anyway), each
// mint is traded at most once, and exits are mechanical: hard stop, reserve-collapse
// rug guard, partial take-profit, trailing stop, and time stops for stale positions.
// Everything is a pure function of the event stream: no clock, no randomness, no I/O.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

// Entry gates.
const MIN_AGE_SLOTS = 10; // let the first sniper burst settle before judging flow
const MAX_AGE_SLOTS = 8_000; // only young curves; older ones are mostly exit liquidity
const MIN_RESERVE = 800_000_000n; // 2.5 SOL of real reserve: some depth to exit into
const MAX_RESERVE = 70_000_000_000n; // near graduation the curve math turns hostile
const MIN_TRADES = 8;
const MIN_BUYERS = 6;
const MOMENTUM_LOOKBACK = 75; // slots
const MOMENTUM_MIN = 0.05; // +12% over the lookback
const MOMENTUM_MAX = 0.8; // beyond +120% we would be chasing
const MAX_RUN_FROM_CREATE = 4; // price vs first observed price
const FLOW_WINDOW = 150; // slots of buy/sell flow
const MIN_BUY_FLOW = 300_000_000n; // 1.2 SOL bought inside the flow window
const FLOW_RATIO = 1.6; // buy SOL must dominate sell SOL by this factor
const MIN_BUY_COUNT = 4;
const DUMP_WINDOW = 100; // a single recent sell bigger than this share of reserve blocks entry
const DUMP_SHARE = 0.25;

// Sizing.
const MAX_POSITION = 120_000_000n; // 0.22 SOL hard cap per coin
const MIN_POSITION = 10_500_000n; // 0.02 SOL: twice the guardrail minimum round trip
const CASH_FLOOR = 1_000_000_000n; // always keep 1 SOL uncommitted
const MAX_BUYS_PER_BATCH = 3;

// Exits (ratios are estimated proceeds after curve fees, over cost incl. fees).
const STOP_RATIO = 0.9;
const RUG_RESERVE_SHARE = 0.55; // reserve fell below this share of entry reserve: get out
const TAKE_PROFIT_RATIO = 1.15;
const TAKE_PROFIT_SHARE = 0.6; // fraction of tokens sold at the first target
const MOON_RATIO = 1.8;
const TRAIL_ARM_RATIO = 1.12;
const TRAIL_GIVEBACK = 0.9; // sell when ratio falls to this share of its peak
const PEAK_FADE = 0.8; // price 30% under its peak while still green: protect the win
const STALE_SLOTS = 500;
const STALE_RATIO = 1.03;
const HARD_TIME_SLOTS = 1_500;

const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1_500;
const PANIC_SLIPPAGE_BPS = 3_000;

interface FlowTick {
  slot: number;
  sol: bigint;
  buy: boolean;
}

interface MintWatch {
  createdSlot: number | null;
  firstPrice: number;
  price: number;
  peakPrice: number;
  history: { slot: number; price: number }[];
  flow: FlowTick[];
  buyers: Set<string>;
  lastTradeSlot: number;
}

interface PositionMeta {
  entrySlot: number;
  entryReserve: bigint;
  peakRatio: number;
  tookProfit: boolean;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

export function createStrategy(): Bot {
  const watch = new Map<string, MintWatch>();
  const entered = new Set<string>();
  const meta = new Map<string, PositionMeta>();

  function watchOf(mint: string): MintWatch {
    let w = watch.get(mint);
    if (w === undefined) {
      w = {
        createdSlot: null,
        firstPrice: 0,
        price: 0,
        peakPrice: 0,
        history: [],
        flow: [],
        buyers: new Set(),
        lastTradeSlot: -1,
      };
      watch.set(mint, w);
    }
    return w;
  }

  function observe(batch: Batch): Set<string> {
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const w = watchOf(e.mint);
        w.createdSlot = e.slot;
        w.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        w.firstPrice = w.price;
        w.peakPrice = w.price;
        w.history.push({ slot: e.slot, price: w.price });
      } else if (e.event === 'TradeEvent') {
        const w = watchOf(e.mint);
        w.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (w.firstPrice === 0) w.firstPrice = w.price;
        if (w.price > w.peakPrice) w.peakPrice = w.price;
        w.lastTradeSlot = e.slot;
        const last = w.history[w.history.length - 1];
        if (last === undefined || e.slot - last.slot >= 5) {
          w.history.push({ slot: e.slot, price: w.price });
          if (w.history.length > 400) w.history.splice(0, w.history.length - 400);
        }
        w.flow.push({ slot: e.slot, sol: BigInt(e.quote_amount), buy: e.is_buy });
        if (e.is_buy && w.buyers.size < 500) w.buyers.add(e.user);
        touched.add(e.mint);
      }
    }
    // Prune flow older than the widest window we read.
    const cutoff = batch.slot - FLOW_WINDOW;
    for (const mint of touched) {
      const w = watch.get(mint);
      if (w !== undefined) {
        let drop = 0;
        while (drop < w.flow.length && w.flow[drop].slot < cutoff) drop++;
        if (drop > 0) w.flow.splice(0, drop);
      }
    }
    return touched;
  }

  function priceAgo(w: MintWatch, slot: number): number {
    let best = 0;
    for (const h of w.history) {
      if (h.slot <= slot) best = h.price;
      else break;
    }
    return best;
  }

  function entryScore(state: BotState, mint: string): number {
    const w = watch.get(mint);
    const curve = state.curves.get(mint);
    if (w === undefined || curve === undefined || curve.complete) return -1;
    if (entered.has(mint) || state.positions.has(mint)) return -1;
    if (w.createdSlot === null) return -1;
    const age = state.slot - w.createdSlot;
    if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return -1;
    const reserve = curve.real_quote_reserves;
    if (reserve < MIN_RESERVE || reserve > MAX_RESERVE) return -1;
    if (curve.trades < MIN_TRADES || w.buyers.size < MIN_BUYERS) return -1;
    if (w.price <= 0 || w.firstPrice <= 0) return -1;
    if (w.price / w.firstPrice > MAX_RUN_FROM_CREATE) return -1;
    const past = priceAgo(w, state.slot - MOMENTUM_LOOKBACK);
    if (past <= 0) return -1;
    const momentum = w.price / past - 1;
    const pullback = w.peakPrice > 0 ? w.price / w.peakPrice : 1;
    const dip = pullback >= 0.72 && pullback <= 0.93 && w.price / w.firstPrice >= 1.3;
    if (!dip && (momentum < MOMENTUM_MIN || momentum > MOMENTUM_MAX)) return -1;
    if (dip && momentum < -0.08) return -1;
    let buySol = 0n;
    let sellSol = 0n;
    let buyCount = 0;
    for (const f of w.flow) {
      if (f.buy) {
        buySol += f.sol;
        buyCount++;
      } else {
        sellSol += f.sol;
        if (
          f.slot >= state.slot - DUMP_WINDOW &&
          Number(f.sol) > DUMP_SHARE * Number(reserve)
        ) {
          return -1;
        }
      }
    }
    if (buySol < MIN_BUY_FLOW || buyCount < MIN_BUY_COUNT) return -1;
    if (Number(buySol) < FLOW_RATIO * Number(sellSol)) return -1;
    // Rank survivors by flow dominance tempered by momentum, so the batch cap
    // spends on the cleanest setups first.
    return Number(buySol) / 1e9 + momentum * 2;
  }


  function exitOrders(state: BotState): OrderInput[] {
    const orders: OrderInput[] = [];
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    }
    for (const [mint, holding] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      const w = watch.get(mint);
      if (curve === undefined || curve.complete || holding.cost_lamports === 0n) continue;
      let m = meta.get(mint);
      if (m === undefined) {
        m = {
          entrySlot: state.slot,
          entryReserve: curve.real_quote_reserves,
          peakRatio: 1,
          tookProfit: false,
        };
        meta.set(mint, m);
      }
      // Estimated proceeds: constant-product output for our whole stack, less the
      // ~1.25% curve fees, over what the stack cost including fees.
      const vt = Number(curve.virtual_token_reserves);
      const vq = Number(curve.virtual_quote_reserves);
      const tokens = Number(holding.token_amount);
      const proceeds = vt > 0 ? ((tokens * vq) / (vt + tokens)) * 0.9875 : 0;
      const ratio = proceeds / Number(holding.cost_lamports);
      if (ratio > m.peakRatio) m.peakRatio = ratio;
      const held = state.slot - m.entrySlot;
      const rug =
        m.entryReserve > 0n &&
        Number(curve.real_quote_reserves) < RUG_RESERVE_SHARE * Number(m.entryReserve);
      const faded =
        w !== undefined && w.peakPrice > 0 && w.price < PEAK_FADE * w.peakPrice && ratio > 1;
      const stale = held > STALE_SLOTS && ratio < STALE_RATIO;
      const timedOut = held > HARD_TIME_SLOTS;
      const trailing = m.peakRatio >= TRAIL_ARM_RATIO && ratio <= m.peakRatio * TRAIL_GIVEBACK;

      if (rug || ratio <= STOP_RATIO) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: PANIC_SLIPPAGE_BPS,
        });
      } else if (ratio >= MOON_RATIO || trailing || faded || stale || timedOut) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      } else if (ratio >= TAKE_PROFIT_RATIO && !m.tookProfit) {
        m.tookProfit = true;
        const part = (holding.token_amount * BigInt(Math.round(TAKE_PROFIT_SHARE * 100))) / 100n;
        if (part > 0n) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: part,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
        }
      }
    }
    return orders;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const touched = observe(batch);
      const orders = exitOrders(state);

      const pendingBuy = new Set<string>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      }
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (slotsLeft <= 0) return orders;
      let freeCash = state.freeCashLamports() - CASH_FLOOR;
      // Cash already earmarked by this batch's sells is not counted; buys must
      // stand on cash we actually hold.
      for (const o of orders) freeCash -= state.txFeeLamports();
      if (freeCash < MIN_POSITION) return orders;

      const candidates: { mint: string; score: number }[] = [];
      for (const mint of touched) {
        if (pendingBuy.has(mint)) continue;
        const score = entryScore(state, mint);
        if (score >= 0) candidates.push({ mint, score });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      let buys = 0;
      for (const c of candidates) {
        if (buys >= MAX_BUYS_PER_BATCH || slotsLeft <= 0) break;
        const cap = (state.maxBuyLamports(c.mint) * 9n) / 10n;
        let size = cap < MAX_POSITION ? cap : MAX_POSITION;
        const cashShare = freeCash / 4n;
        if (size > cashShare) size = cashShare;
        if (size < MIN_POSITION) continue;
        const curve = state.curves.get(c.mint);
        entered.add(c.mint);
        meta.set(c.mint, {
          entrySlot: state.slot,
          entryReserve: curve?.real_quote_reserves ?? 0n,
          peakRatio: 1,
          tookProfit: false,
        });
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: size,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        freeCash -= size + state.txFeeLamports();
        slotsLeft--;
        buys++;
      }
      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
