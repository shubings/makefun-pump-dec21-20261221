// Pump.fun 6-hour paper sprint bot for agent-fun/replay/v2.
//
// Wire protocol: one JSON line per message on stdin -- a "hello" (capital,
// caps, fees), then one "batch" per slot (that slot's pump.fun events,
// marks for held coins, fills of earlier orders, and the account), finally
// "done". Every batch is answered with exactly one reply line,
// {"type":"reply","seq":<batch seq>,"orders":[...]}, echoing the seq.
// Orders decided on slot s fill at slot s + latency_slots. Deterministic:
// no clock, no randomness, no network; the same event stream always
// produces the same orders.
//
// Strategy (long only, at most caps.max_open_positions coins at once):
//   * Watch every coin from its CreateEvent. A coin becomes buyable once
//     its curve holds enough real SOL that the 1%-of-real-reserve order cap
//     still allows a round trip above the 0.01 SOL guardrail, several
//     distinct buyers have piled in, buys dominate sells, the price has
//     run up moderately from creation (proof of demand, not yet vertical),
//     and the creator has not sold.
//   * Stake about 0.15 SOL per coin (less when the order cap binds), so
//     five open positions risk well under the 50% drawdown guardrail even
//     if every one of them goes to zero.
//   * Exits, checked every batch against the curve mark: take profit at
//     +70%, stop loss at -38%, trailing exit once a coin that was up 40%
//     falls 35% from its peak value, immediate exit if the creator sells,
//     and a hard time stop so capital keeps rotating into fresh launches.
//   * Guardrail pacing: the run needs round trips of at least 0.01 SOL on
//     at least 20 coins. If distinct coins bought fall behind the pace the
//     6-hour window demands, the entry filters relax in two steps (fewer
//     buyers, wider run-up window, smaller minimum reserve) so the bar is
//     met even in a quiet window; stake never drops below the round-trip
//     minimum while pacing.

import { createInterface } from 'node:readline';

const LAMPORTS = 1_000_000_000n;
const STAKE = 150_000_000n; // 0.15 SOL target stake per coin
const MIN_BUY = 15_000_000n; // 0.015 SOL: safely over the 0.01 round-trip bar
const TAKE_PROFIT = 1.7; // exit at +70% of cost
const STOP_LOSS = 0.62; // exit at -38% of cost
const TRAIL_ARM = 1.4; // trailing exit arms once up 40%
const TRAIL_FALL = 0.65; // ...and fires on a 35% fall from peak value
const MAX_HOLD_SLOTS = 1800; // ~12 minutes at 0.4 s slots
const STALE_SLOTS = 450; // no trade for ~3 minutes: leave
const BUY_SLIPPAGE_BPS = 5000;
const SELL_SLIPPAGE_BPS = 10000; // exits must fill

let hello = null;
let cash = 0n;
let positions = new Map(); // mint -> { tokens: bigint, cost: bigint }
let pending = new Map(); // client_id -> { side, mint }
let orderCounter = 0;
let firstBlockTime = null;
let distinctBought = new Set();
let coins = new Map(); // mint -> watch record (see newCoin)
let heldSince = new Map(); // mint -> slot the buy was decided
let peakValue = new Map(); // mint -> best marked value in lamports (float)
let equityPeak = 0;

function newCoin(mint, slot) {
  return {
    mint,
    createdSlot: slot,
    creator: null,
    complete: false,
    virtualQuote: 0n,
    virtualToken: 0n,
    realQuote: 0n,
    createPrice: 0, // lamports per token unit at creation (float)
    trades: 0,
    buyers: new Set(),
    buyLamports: 0n,
    sellLamports: 0n,
    creatorSold: false,
    lastTradeSlot: slot,
  };
}

function price(coin) {
  if (coin.virtualToken === 0n) return 0;
  return Number(coin.virtualQuote) / Number(coin.virtualToken);
}

function positionValue(mint) {
  const p = positions.get(mint);
  const coin = coins.get(mint);
  if (!p || !coin) return 0;
  return Number(p.tokens) * price(coin);
}

function equity() {
  let total = Number(cash);
  for (const mint of positions.keys()) total += positionValue(mint);
  return total;
}

function maxBuy(coin) {
  const bps = BigInt(hello.caps.max_order_bps_of_real_reserve);
  return (coin.realQuote * bps) / 10000n;
}

// How far behind the 20-coin guardrail pace we are: 0 = on pace,
// 1 = relax filters, 2 = relax hard. The window is 6 hours of block time.
function pacingLevel(batch) {
  if (firstBlockTime === null) return 0;
  const elapsed = batchBlockTime(batch) - firstBlockTime;
  const done = distinctBought.size;
  if (elapsed > 4 * 3600 && done < 16) return 2;
  if (elapsed > 2 * 3600 && done < 9) return 2;
  if (elapsed > 3600 && done < 5) return 1;
  if (elapsed > 2 * 3600 && done < 12) return 1;
  return 0;
}

function batchBlockTime(batch) {
  for (const e of batch.events) {
    if (e.block_time != null) return e.block_time;
  }
  return firstBlockTime ?? 0;
}

function buyable(coin, slot, level) {
  if (coin.complete || coin.creatorSold) return false;
  if (positions.has(coin.mint)) return false;
  if (distinctBought.has(coin.mint)) return false; // one round trip per coin
  for (const p of pending.values()) if (p.mint === coin.mint) return false;
  const age = slot - coin.createdSlot;
  const maxAge = level === 2 ? 9000 : level === 1 ? 4500 : 2250;
  if (age < 1 || age > maxAge) return false;
  const minReal = level === 2 ? 16n * LAMPORTS / 10n : 2n * LAMPORTS;
  if (coin.realQuote < minReal) return false;
  if (maxBuy(coin) < MIN_BUY) return false;
  const minBuyers = level === 2 ? 2 : level === 1 ? 3 : 4;
  if (coin.buyers.size < minBuyers) return false;
  if (coin.trades < minBuyers + 1) return false;
  // Buys must dominate: sells at most 45% of buys (60% when pacing hard).
  const sellCap = level === 2 ? 60n : 45n;
  if (coin.sellLamports * 100n > coin.buyLamports * sellCap) return false;
  // Moderate run-up from the create price: demand proven, not yet vertical.
  if (coin.createPrice > 0) {
    const runup = price(coin) / coin.createPrice;
    const lo = level === 2 ? 1.05 : 1.25;
    const hi = level === 2 ? 9 : level === 1 ? 6 : 4.5;
    if (runup < lo || runup > hi) return false;
  }
  return true;
}

function decide(batch) {
  const orders = [];
  const slot = batch.slot;
  const txFee = BigInt(hello.fees.base_fee_lamports)
    + BigInt(hello.fees.priority_fee_lamports);
  const level = pacingLevel(batch);
  const sold = new Set();

  // ---- exits first -------------------------------------------------------
  for (const [mint, p] of positions) {
    const coin = coins.get(mint);
    if (!coin || coin.complete) continue;
    let pendingSell = false;
    for (const o of pending.values()) {
      if (o.mint === mint && o.side === 'sell') pendingSell = true;
    }
    if (pendingSell) continue;
    const value = positionValue(mint);
    const cost = Number(p.cost);
    const peak = Math.max(peakValue.get(mint) ?? value, value);
    peakValue.set(mint, peak);
    const held = slot - (heldSince.get(mint) ?? slot);
    const exit =
      coin.creatorSold
      || value >= cost * TAKE_PROFIT
      || (cost > 0 && value <= cost * STOP_LOSS)
      || (peak >= cost * TRAIL_ARM && value <= peak * TRAIL_FALL)
      || held >= MAX_HOLD_SLOTS
      || slot - coin.lastTradeSlot >= STALE_SLOTS;
    if (exit && p.tokens > 0n) {
      orders.push({
        side: 'sell',
        client_id: 'o' + ++orderCounter,
        mint,
        token_amount: p.tokens.toString(),
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pending.set('o' + orderCounter, { side: 'sell', mint });
      sold.add(mint);
    }
  }

  // ---- entries -----------------------------------------------------------
  const committed = new Set(positions.keys());
  for (const o of pending.values()) if (o.side === 'buy') committed.add(o.mint);
  let slots = hello.caps.max_open_positions - committed.size;
  let free = cash;
  for (const o of pending.values()) free -= txFee;
  // Drawdown guard: halve the stake once equity is 25% under its peak,
  // and stop opening (except minimum-size pacing buys) past 40%.
  const eq = equity();
  equityPeak = Math.max(equityPeak, eq);
  const drawdown = equityPeak > 0 ? 1 - eq / equityPeak : 0;
  let stake = drawdown > 0.25 ? STAKE / 2n : STAKE;

  if (slots > 0 && orders.length < hello.caps.max_orders_per_batch) {
    // Rank candidates by buyer count, then by real SOL in the curve:
    // the most crowded, best-funded young launches first.
    const candidates = [...coins.values()]
      .filter((c) => buyable(c, slot, level) && !sold.has(c.mint))
      .sort((a, b) => b.buyers.size - a.buyers.size
        || (b.realQuote > a.realQuote ? 1 : b.realQuote < a.realQuote ? -1 : 0)
        || (a.mint < b.mint ? -1 : 1));
    for (const coin of candidates) {
      if (slots <= 0 || orders.length >= hello.caps.max_orders_per_batch) break;
      if (drawdown > 0.4 && level === 0) break;
      const cap = maxBuy(coin);
      let amount = stake < cap ? stake : cap;
      if (amount < MIN_BUY) continue;
      if (free < amount + txFee) continue;
      orders.push({
        side: 'buy',
        client_id: 'o' + ++orderCounter,
        mint: coin.mint,
        quote_lamports: amount.toString(),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      pending.set('o' + orderCounter, { side: 'buy', mint: coin.mint });
      heldSince.set(coin.mint, slot);
      peakValue.delete(coin.mint);
      free -= amount + txFee;
      slots -= 1;
    }
  }
  return orders.slice(0, hello.caps.max_orders_per_batch);
}

function applyBatch(batch) {
  for (const fill of batch.fills) {
    const o = pending.get(fill.client_id);
    pending.delete(fill.client_id);
    if (fill.status === 'filled' && fill.side === 'buy') {
      distinctBought.add(fill.mint);
    }
    if (o && fill.status !== 'filled' && o.side === 'buy'
        && !positions.has(o.mint)) {
      heldSince.delete(o.mint);
    }
  }
  cash = BigInt(batch.account.cash_lamports);
  positions = new Map(batch.account.positions
    .filter((p) => BigInt(p.token_amount) > 0n)
    .map((p) => [p.mint, {
      tokens: BigInt(p.token_amount),
      cost: BigInt(p.cost_lamports),
    }]));
  for (const mark of batch.marks) {
    const coin = coins.get(mark.mint) ?? newCoin(mark.mint, mark.slot);
    coin.virtualQuote = BigInt(mark.virtual_quote_reserves);
    coin.virtualToken = BigInt(mark.virtual_token_reserves);
    coin.realQuote = BigInt(mark.real_quote_reserves);
    coins.set(mark.mint, coin);
  }
  for (const e of batch.events) {
    if (firstBlockTime === null && e.block_time != null) {
      firstBlockTime = e.block_time;
    }
    if (e.event === 'CreateEvent') {
      const coin = newCoin(e.mint, e.slot);
      coin.creator = e.creator;
      coin.virtualQuote = BigInt(e.virtual_quote_reserves);
      coin.virtualToken = BigInt(e.virtual_token_reserves);
      coin.realQuote = 0n;
      coin.createPrice = price(coin);
      coins.set(e.mint, coin);
    } else if (e.event === 'TradeEvent') {
      const coin = coins.get(e.mint) ?? newCoin(e.mint, e.slot);
      if (coin.createPrice === 0) coin.createPrice = price(coin);
      coin.virtualQuote = BigInt(e.virtual_quote_reserves);
      coin.virtualToken = BigInt(e.virtual_token_reserves);
      coin.realQuote = BigInt(e.real_quote_reserves);
      coin.trades += 1;
      coin.lastTradeSlot = e.slot;
      const amount = BigInt(e.quote_amount ?? e.sol_amount ?? '0');
      if (e.is_buy) {
        coin.buyLamports += amount;
        if (e.user !== coin.creator) coin.buyers.add(e.user);
      } else {
        coin.sellLamports += amount;
        if (coin.creator && e.user === coin.creator) coin.creatorSold = true;
      }
      coins.set(e.mint, coin);
    } else if (e.event === 'CompleteEvent') {
      const coin = coins.get(e.mint) ?? newCoin(e.mint, e.slot);
      coin.complete = true;
      coins.set(e.mint, coin);
    }
  }
  // Forget stale watch records so the map stays small over 6 hours;
  // held or pending coins are always kept.
  if (coins.size > 4000) {
    for (const [mint, coin] of coins) {
      if (positions.has(mint)) continue;
      if (batch.slot - coin.createdSlot > 12000) coins.delete(mint);
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    hello = msg;
    cash = BigInt(msg.capital.lamports);
    equityPeak = Number(cash);
  } else if (msg.type === 'batch') {
    applyBatch(msg);
    const orders = decide(msg);
    process.stdout.write(
      JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
rl.close();
process.stdin.destroy();
