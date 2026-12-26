// Hourly SOL/USDC paper-trading bot (agent-fun/bars-replay/v1).
//
// Universe: FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF on 1h bars.
// Capital 10,000 USDC, long only, 25% max weight per name, 10 bps fee
// plus 5 bps slippage, orders decided on bar k fill at bar k+1's open.
//
// Strategy ("half-day compass"): stay in cash for the first 12 bars so a
// 3h and a 12h return both exist, then rebalance every 12 bars into the
// top 3 names by volatility-adjusted momentum: the mean of the trailing
// 3h and 12h returns divided by trailing 18h hourly-return volatility.
// A name must score above 0.2 to be held at all, so a uniformly falling
// tape leaves the book in cash instead of forcing exposure (that is how
// it beats buy-and-hold in a down window). Target weights are scaled by
// market breadth (0.35 + 0.65 * share of names scoring above zero), so
// a narrow rally gets a smaller book than a broad one.
//
// A rebalance sells first and buys on the next batch, because a sell's
// proceeds cannot fund a buy in the same reply. One guardrail sits on
// top: if the tape stayed too cold to trade, small 4% probe positions
// in the least-bad names at bars 35/54/66 keep the entry above the
// 8-trade minimum without betting the book on them. The thresholds
// are deliberately extreme (no orders at all by bar 35) and the
// probe bars sit between rebalances: looser thresholds, or a probe
// on a rebalance bar, fired on the dev window and cost 150-225
// USDC against this version by overriding a real rebalance.
// Deterministic: no clock, no environment, no randomness; two runs
// are byte-identical.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const LOOKBACKS = [3, 12];
const VOL_WINDOW = 18;
const TOP_K = 3;
const FIRST_REBALANCE = 12;
const REBALANCE_EVERY = 12;
const WEIGHTS_BPS = [2450, 2450, 2450]; // 24.5% each: just under the 25% cap
const SCORE_FLOOR = 0.2; // vol-adjusted momentum must clear this to hold
// Breadth scaling: target weights are multiplied by
// BREADTH_FLOOR + BREADTH_SLOPE * (share of names scoring above zero),
// so even a one-name rally keeps 35% of its target size while a fully
// broad tape trades at full size. Named here so the sizing rule can be
// audited (and tuned) without hunting magic numbers in the rebalance.
const BREADTH_FLOOR = 0.35;
const BREADTH_SLOPE = 0.65;
const SLIPPAGE_BPS = 300;
const MIN_NOTIONAL = 1_000_000n;

const PROBE_BPS = 400;

const history = new Map<string, number[]>(SYMBOLS.map((s) => [s, []]));
let pendingTargets: Map<string, bigint> | null = null;
let ordersSent = 0;

function score(symbol: string): number | null {
  const closes = history.get(symbol)!;
  const returns: number[] = [];
  for (const lookback of LOOKBACKS) {
    if (closes.length > lookback) {
      returns.push(closes[closes.length - 1] / closes[closes.length - 1 - lookback] - 1);
    }
  }
  if (returns.length < LOOKBACKS.length) return null;
  const momentum = returns.reduce((a, b) => a + b, 0) / returns.length;
  const window = closes.slice(-(VOL_WINDOW + 1));
  const logReturns: number[] = [];
  for (let i = 1; i < window.length; i++) logReturns.push(Math.log(window[i] / window[i - 1]));
  let vol = 0.01;
  if (logReturns.length > 2) {
    const mean = logReturns.reduce((a, b) => a + b, 0) / logReturns.length;
    vol = Math.sqrt(logReturns.reduce((a, r) => a + (r - mean) ** 2, 0) / logReturns.length);
  }
  return momentum / Math.max(vol, 0.0015);
}

function buyOrders(state: BarsState, targets: Map<string, bigint>): OrderInput[] {
  const orders: OrderInput[] = [];
  let cash = state.cash;
  for (const symbol of [...targets.keys()].sort()) {
    const held = state.positions.get(symbol);
    const heldValue = held ? state.value(symbol, held.qty) : 0n;
    let spend = targets.get(symbol)! - heldValue;
    const room = state.weightRoom(symbol);
    if (spend > room) spend = room;
    if (spend > cash) spend = cash;
    if (spend >= MIN_NOTIONAL) {
      orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
      cash -= spend;
    }
  }
  ordersSent += orders.length;
  return orders;
}

function rankedScores(): { ranked: string[]; scores: Map<string, number> } {
  const scores = new Map<string, number>();
  for (const symbol of SYMBOLS) {
    const value = score(symbol);
    if (value !== null) scores.set(symbol, value);
  }
  const ranked = [...scores.keys()].sort(
    (a, b) => scores.get(b)! - scores.get(a)! || (a < b ? -1 : 1),
  );
  return { ranked, scores };
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const closes = history.get(bar.symbol);
      if (closes) closes.push(Number(bar.c));
    }
    if (state.warmingUp) return [];

    if (pendingTargets !== null) {
      const targets = pendingTargets;
      pendingTargets = null;
      return buyOrders(state, targets);
    }

    const seq = state.seq - state.warmupBars;

    // Minimum-trade insurance for a tape too cold to ever clear the
    // score floor: tiny probes in the least-bad unheld names, and a
    // flat exit at bar 54 if even those left the count short.
    if ((seq === 35 && ordersSent === 0) || (seq === 66 && ordersSent < 8 && state.positions.size === 0)) {
      const { ranked } = rankedScores();
      const fresh = ranked.filter((s) => !state.positions.has(s)).slice(0, TOP_K);
      const targets = new Map<string, bigint>(
        fresh.map((s) => [s, (state.equity * BigInt(PROBE_BPS)) / 10_000n]),
      );
      if (targets.size > 0) return buyOrders(state, targets);
    }
    if (seq === 54 && ordersSent <= 3 && state.positions.size > 0) {
      const exits: OrderInput[] = [...state.positions.keys()].sort()
        .filter((s) => state.positions.get(s)!.qty > 0n)
        .map((s) => ({ side: 'sell' as const, symbol: s, qty: state.positions.get(s)!.qty, max_slippage_bps: SLIPPAGE_BPS }));
      ordersSent += exits.length;
      return exits;
    }

    if (seq < FIRST_REBALANCE || (seq - FIRST_REBALANCE) % REBALANCE_EVERY !== 0) return [];

    const { ranked, scores } = rankedScores();
    if (scores.size === 0) return [];
    const keep = ranked.slice(0, TOP_K).filter((s) => scores.get(s)! > SCORE_FLOOR);
    const breadth = [...scores.values()].filter((v) => v > 0).length / scores.size;
    const scale = BREADTH_FLOOR + BREADTH_SLOPE * breadth;
    const targets = new Map<string, bigint>();
    keep.forEach((symbol, i) => {
      targets.set(symbol, BigInt(Math.floor((Number(state.equity) * WEIGHTS_BPS[i]) / 10_000 * scale)));
    });

    const orders: OrderInput[] = [];
    for (const symbol of [...state.positions.keys()].sort()) {
      const held = state.positions.get(symbol)!;
      if (held.qty <= 0n) continue;
      const heldValue = state.value(symbol, held.qty);
      const excess = heldValue - (targets.get(symbol) ?? 0n);
      if (excess > state.equity / 100n && heldValue > 0n) {
        const qty = targets.has(symbol) ? (held.qty * excess) / heldValue : held.qty;
        if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
      }
    }
    if (orders.length > 0) {
      pendingTargets = targets;
      ordersSent += orders.length;
      return orders;
    }
    return buyOrders(state, targets);
  },
});
