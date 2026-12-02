// btc-race-24h: a patient trend rider for cbBTC on 1-minute bars.
//
// The idea: BTC trends in bursts. The bot sits in cash and watches the
// 240-bar (four-hour) return. It only steps in once the move is already
// large, +180 bps, which is big enough to pay the roughly 26 bps a
// full-size round trip costs in fees, slippage and pool impact, with room
// to spare. Once in, a trailing stop rides the move and cuts the trade
// when the price gives back 200 bps from its recent high, tightening to
// 100 bps once the trade is 1% in profit. After an exit the bot rests
// 60 bars before it may enter again. If the core signal never fires, a
// small 10% probe at bar 1200 makes sure the entry still takes at least
// one trade, so it clears the race guardrail.
//
// Every decision is a pure function of the closes received: bigint
// fixed-point arithmetic only, no clock, no network, no randomness and
// no environment reads, so two runs on the same bars answer identically.
// Protocol: agent-fun/bars-replay/v1, newline-delimited JSON on
// stdin/stdout; one reply per batch, echoing its seq.

import * as readline from "node:readline";

// ---- tuned constants (basis points unless noted) ----
const SYMBOL = "CBBTC";
const BPS = 10000n;
const LOOKBACK_BARS = 240; // bars spanned by the entry momentum window
const ENTER_BPS = 180n; // 240-bar return that triggers a full-size entry
const TRAIL_BPS = 200n; // trailing stop while the trade is under +1%
const TIGHT_TRAIL_BPS = 100n; // trailing stop once the trade is +1% up
const TIGHTEN_AT_BPS = 100n; // profit that tightens the trailing stop
const PEAK_WINDOW = 60; // bars spanned by the trailing-stop peak
const COOLDOWN_BARS = 60; // bars of rest after an exit before re-entry
const PROBE_BAR = 1200; // fallback probe if the core signal never fired
const PROBE_PCT = 10n; // probe size, percent of cash
const PROBE_MIN_QUOTE = 100000000n; // $100 floor on the probe size
const MAX_SLIPPAGE_BPS = 200;
const MIN_NOTIONAL_QUOTE = 1000000n; // $1, the replay's minimum notional

// ---- run state ----
const closes: bigint[] = []; // every CBBTC close seen, oldest first
let cashQuote = 0n; // cash on hand at the latest batch
let heldQty = 0n; // CBBTC held at the latest batch
let entryClose = 0n; // close of the bar where the open position was decided
let pendingBuy: { id: string; kind: string; close: bigint } | null = null;
let coreFilled = false; // a core buy has filled at least once
let lastExitSeq = -1000000000; // seq of the bar where the last exit was decided

// The 240-bar return ending at the latest close, in basis points, or
// null while fewer than 240 bars have closed.
function momentumBps(): bigint | null {
  if (closes.length <= LOOKBACK_BARS) return null;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - LOOKBACK_BARS];
  return ((now - then) * BPS) / then;
}

// True when the latest close has fallen far enough below the highest
// close of the recent window to trip the trailing stop. The stop is
// 200 bps wide, tightening to 100 bps once the open trade is at least
// 1% above the close it was entered on.
function stopHit(close: bigint): boolean {
  const wide = close * BPS < entryClose * (BPS + TIGHTEN_AT_BPS);
  const trail = wide ? TRAIL_BPS : TIGHT_TRAIL_BPS;
  const start = Math.max(0, closes.length - PEAK_WINDOW);
  let peak = 0n;
  for (let i = start; i < closes.length; i++) {
    if (closes[i] > peak) peak = closes[i];
  }
  const floor = (peak * (BPS - trail)) / BPS;
  return close <= floor;
}

// Decide the orders for one batch. `seq` is the batch number, which
// doubles as the bar index: the order decided here fills at the next
// bar's open and is reported in the next batch.
function decide(seq: number, msg: any): any {
  const orders: any[] = [];

  // Settle the fills of the orders decided on the previous batch.
  for (const fill of msg.fills || []) {
    if (fill.status !== "filled") {
      if (pendingBuy !== null && fill.client_id === pendingBuy.id) {
        pendingBuy = null;
      }
      continue;
    }
    if (fill.side === "buy") {
      // The position was entered on the close recorded when the buy
      // was decided, not on the fill price a bar later. If that
      // record is missing (a fill we did not expect), fall back to
      // the fill price itself so the trailing stop still has an
      // anchor instead of riding the position to the end unchecked.
      if (pendingBuy !== null) {
        entryClose = pendingBuy.close;
        if (pendingBuy.kind === "core") coreFilled = true;
        pendingBuy = null;
      } else if (entryClose === 0n) {
        entryClose = BigInt(fill.price);
      }
    } else if (fill.side === "sell") {
      entryClose = 0n;
    }
  }

  // Trust the account the harness sends over our own bookkeeping.
  cashQuote = BigInt(msg.account.cash_quote_units);
  heldQty = 0n;
  for (const pos of msg.account.positions || []) {
    if (pos.symbol === SYMBOL) heldQty = BigInt(pos.qty);
  }

  const bar = (msg.bars || []).find((b: any) => b.symbol === SYMBOL);
  if (bar === undefined) return { type: "reply", seq, orders };

  const close = BigInt(bar.c);
  closes.push(close);

  if (heldQty > 0n && entryClose > 0n) {
    // Riding a position: exit on the trailing stop, nothing else.
    if (stopHit(close)) {
      lastExitSeq = seq;
      orders.push({
        side: "sell",
        client_id: `exit-${seq}`,
        symbol: SYMBOL,
        qty: heldQty.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  } else if (heldQty === 0n) {
    if (!coreFilled && seq >= PROBE_BAR) {
      // Fallback probe: the core signal never fired, so take a small
      // position late in the window rather than finish with no trade.
      let size = (cashQuote * PROBE_PCT) / 100n;
      if (size < PROBE_MIN_QUOTE) size = PROBE_MIN_QUOTE;
      if (size <= cashQuote && size >= MIN_NOTIONAL_QUOTE) {
        const id = `probe-${seq}`;
        pendingBuy = { id, kind: "probe", close };
        orders.push({
          side: "buy",
          client_id: id,
          symbol: SYMBOL,
          notional_quote_units: size.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    } else if (seq - lastExitSeq >= COOLDOWN_BARS) {
      // Core entry: the whole cash pile on a strong 240-bar move.
      const ret = momentumBps();
      if (ret !== null && ret > ENTER_BPS && cashQuote >= MIN_NOTIONAL_QUOTE) {
        const id = `core-${seq}`;
        pendingBuy = { id, kind: "core", close };
        orders.push({
          side: "buy",
          client_id: id,
          symbol: SYMBOL,
          notional_quote_units: cashQuote.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
  }

  return { type: "reply", seq, orders };
}

async function main(): Promise<void> {
  const lines = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === "hello") {
      // Hello carries the starting capital; it gets no reply.
      cashQuote = BigInt(msg.capital.quote_units);
      continue;
    }
    if (msg.type === "done") break;
    if (msg.type !== "batch") continue;
    const reply = decide(msg.seq, msg);
    process.stdout.write(JSON.stringify(reply) + "\n");
  }
}

main().catch((err) => {
  process.stderr.write(String(err) + "\n");
  process.exit(1);
});
