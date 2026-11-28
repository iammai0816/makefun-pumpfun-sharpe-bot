// Sharpe-first early-momentum paper trader for the pump.fun replay harness.
//
// The harness speaks agent-fun/replay/v2: it sends a `hello` message, then one
// `batch` per slot (each batch carries that slot's events, marks, fills and the
// account), then `done`. The bot answers every batch with one reply carrying
// its `orders` for that slot. Orders decided on a batch fill two slots later
// (latency_slots 2), so every decision here is made on the reserves the batch
// reports, never on a fill that has not arrived yet.
//
// Scoring is by hourly Sharpe ratio on a 6-hour forward replay, and a paid
// place needs net PnL above 0 after every fee. So this bot is Sharpe-first,
// not moonshot-first: many small, quick round trips across many distinct
// mints, tight stops, and no single mint allowed to dominate variance. A
// round trip costs roughly 2.5% in curve fees (95 bps protocol + 30 bps
// creator, each side) plus 105,000 lamports of transaction fees per order, so
// a trade is only taken when the mint already shows a clear edge and the
// exit is fast.
//
// Entry (per mint, once only, never re-entered after an exit): within 900
// slots of its CreateEvent, cumulative buy volume >= 1.5 SOL, at least 8 buy
// trades, buys >= 70% of trades, and the current price >= 1.10x the creation
// price. Size is min(0.05 SOL, the harness per-order cap for the mint, free
// cash minus a 0.2 SOL reserve); a buy under the 0.01 SOL round-trip minimum
// is skipped, as is any buy while 5 positions are already committed.
//
// Exit (sell the whole position, one order, 500 bps max slippage):
// take-profit at entry x 1.15, stop-loss at entry x 0.94, a trailing exit
// when the price falls to 0.96x its peak while still >= 1.03x entry, and a
// time stop 2400 slots after entry. Complete mints are never bought or sold
// (the harness closes them itself).
//
// Deterministic: no clock, no environment, no Math.random. The only seed in
// play is the hello seed the harness provides, and this strategy does not
// even need it — every decision is a pure function of the batches seen.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
} from "./vendor/makefun-bot.ts";

const SOL = LAMPORTS_PER_SOL;

// Entry gate.
const ENTRY_WINDOW_SLOTS = 900;
const MIN_BUY_VOLUME_LAMPORTS = 2_500_000_000n; // 2.5 SOL of buys
const MIN_BUY_TRADES = 12;
const MIN_BUY_SHARE_NUM = 70; // buys >= 70% of trades
const MIN_BUY_SHARE_DEN = 100;
const ENTRY_PRICE_NUM = 110; // price >= creation price x 1.10
const ENTRY_PRICE_DEN = 100;

// Sizing.
const TARGET_BUY_LAMPORTS = 50_000_000n; // 0.05 SOL
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL round-trip minimum
const CASH_RESERVE_LAMPORTS = 200_000_000n; // 0.2 SOL kept free
const MAX_SLIPPAGE_BPS = 500;

// Exits. Tuning pass 1 (after dev grade v1: -0.383 SOL, win rate 33.9%,
// TP +15% / SL -6% could not clear ~2.9% round-trip fees): let winners run
// further and stop out a little wider, so the win rate the strategy already
// gets is enough to beat fees. Breakeven win rate at TP +30% / SL -8% is
// ~29% vs ~42% at the old +15% / -6%. The trailing exit does most of the
// work now: it arms only once +8% up and gives back 10% from the peak
// instead of 4%, so choppy curves do not shake the bot out of a runner.
const TAKE_PROFIT_NUM = 130; // entry x 1.30
const STOP_LOSS_NUM = 92; // entry x 0.92
const TRAILING_PEAK_NUM = 90; // peak x 0.90
const TRAILING_MIN_NUM = 108; // ...but only once price >= entry x 1.08
const TIME_STOP_SLOTS = 3600;

interface MintTrack {
  createdSlot: number | null;
  createPrice: number; // lamports per token at creation
  buyVolume: bigint; // lamports of buy-side sol_amount seen
  buyTrades: number;
  totalTrades: number;
  entered: boolean; // a buy was sent for this mint
  exited: boolean; // its position was sold (never re-enter)
  complete: boolean;
  entrySlot: number;
  peak: number; // highest price seen while holding, lamports per token
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

export class SharpeBot {
  private readonly watched = new Map<string, MintTrack>();
  private readonly peaks = new Map<string, number>();

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const slot = batch.slot;

    // Fold this batch's events into the per-mint tracks. Only mints that
    // moved in this batch can newly pass the entry gate, so collect them.
    const moved = new Set<string>();
    for (const event of batch.events) {
      if (event.event === "CreateEvent") {
        const price = priceOf(
          BigInt(event.virtual_quote_reserves),
          BigInt(event.virtual_token_reserves),
        );
        this.watched.set(event.mint, {
          createdSlot: event.slot,
          createPrice: price,
          buyVolume: 0n,
          buyTrades: 0,
          totalTrades: 0,
          entered: false,
          exited: false,
          complete: false,
          entrySlot: 0,
          peak: 0,
        });
        moved.add(event.mint);
      } else if (event.event === "TradeEvent") {
        let track = this.watched.get(event.mint);
        if (track === undefined) {
          // First seen through a trade: creation price is unknown, so use
          // the first trade's reserves as the reference price.
          track = {
            createdSlot: null,
            createPrice: priceOf(
              BigInt(event.virtual_quote_reserves),
              BigInt(event.virtual_token_reserves),
            ),
            buyVolume: 0n,
            buyTrades: 0,
            totalTrades: 0,
            entered: false,
            exited: false,
            complete: false,
            entrySlot: 0,
            peak: 0,
          };
          this.watched.set(event.mint, track);
        }
        track.totalTrades += 1;
        if (event.is_buy) {
          track.buyTrades += 1;
          track.buyVolume += BigInt(event.sol_amount);
        }
        moved.add(event.mint);
      } else if (event.event === "CompleteEvent") {
        const track = this.watched.get(event.mint);
        if (track !== undefined) track.complete = true;
        this.peaks.delete(event.mint);
      }
    }

    // Prune stale tracks: a mint older than the entry window that was never
    // entered can never pass the gate again. Held mints are kept via the
    // position loop below, not via this map.
    if (this.watched.size > 4000) {
      for (const [mint, track] of this.watched) {
        if (
          track.createdSlot !== null &&
          slot - track.createdSlot > ENTRY_WINDOW_SLOTS &&
          !track.entered &&
          !state.positions.has(mint)
        ) {
          this.watched.delete(mint);
        }
      }
    }

    // Exits first: free a position slot before deciding entries.
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      if (price <= 0) continue;
      const track = this.watched.get(mint);
      const entryPrice =
        Number(holding.cost_lamports) / Number(holding.token_amount);
      if (entryPrice <= 0) continue;
      const peak = Math.max(this.peaks.get(mint) ?? 0, price, entryPrice);
      this.peaks.set(mint, peak);
      const entrySlot = track?.entrySlot ?? 0;
      const takeProfit = price >= (entryPrice * TAKE_PROFIT_NUM) / 100;
      const stopLoss = price <= (entryPrice * STOP_LOSS_NUM) / 100;
      const trailing =
        price <= (peak * TRAILING_PEAK_NUM) / 100 &&
        price >= (entryPrice * TRAILING_MIN_NUM) / 100;
      const timedOut =
        entrySlot > 0 && slot - entrySlot > TIME_STOP_SLOTS;
      if (takeProfit || stopLoss || trailing || timedOut) {
        orders.push({
          side: "sell",
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        if (track !== undefined) track.exited = true;
        this.peaks.delete(mint);
      }
    }

    // Entries: only mints that moved in this batch, in first-seen order.
    for (const mint of moved) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (state.committedPositionCount() + orders.filter((o) => o.side === "buy").length >= state.hello.caps.max_open_positions) break;
      const track = this.watched.get(mint);
      const curve = state.curves.get(mint);
      if (track === undefined || curve === undefined) continue;
      if (track.complete || track.entered || track.exited) continue;
      if (state.positions.has(mint)) continue;
      if (track.createdSlot !== null && slot - track.createdSlot > ENTRY_WINDOW_SLOTS) continue;
      if (track.buyVolume < MIN_BUY_VOLUME_LAMPORTS) continue;
      if (track.buyTrades < MIN_BUY_TRADES) continue;
      if (track.totalTrades === 0) continue;
      if (track.buyTrades * MIN_BUY_SHARE_DEN < track.totalTrades * MIN_BUY_SHARE_NUM) continue;
      const price = priceOf(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      if (price <= 0 || track.createPrice <= 0) continue;
      if (price * ENTRY_PRICE_DEN < track.createPrice * ENTRY_PRICE_NUM) continue;
      const cap = state.maxBuyLamports(mint);
      let size = TARGET_BUY_LAMPORTS;
      if (cap < size) size = cap;
      const free = state.freeCashLamports() - CASH_RESERVE_LAMPORTS;
      if (free < size) size = free;
      if (size < MIN_BUY_LAMPORTS) continue;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: size,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      track.entered = true;
      track.entrySlot = slot;
      track.peak = price;
    }

    return orders;
  }
}
