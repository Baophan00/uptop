/**
 * The bonding curve, mirrored from the Move module.
 *
 * The hosted indexer stores no price per trade — `fungible_asset_activities`
 * rows carry an amount and a timestamp and nothing else. That is why the chart
 * used to be empty: there was no series to draw.
 *
 * The curve is deterministic, though. Given the reserves at launch and the real
 * token amount of every trade in order, the quote that changed hands and the
 * price it traded at fall straight out of the same constant-product formula the
 * contract runs. So the history is reconstructed from real on-chain trades
 * rather than invented — which is the only reason this is allowed to render.
 *
 * Everything here is 128-bit in the contract, so it is BigInt here too: the
 * invariant `k` is around 3e24 and a double would lose the low digits.
 */

/** Token base units per whole token. The module mints 6 decimals. */
export const TOKEN_SCALE = BigInt(1_000_000);
/** Whole tokens minted at launch, curve allocation plus pool allocation. */
export const TOTAL_SUPPLY = 1_000_000_000;

/** Mirror of the module's ceil division, so the replay rounds the way the
 *  contract charged: always in the curve's favour. */
function divCeil(a: bigint, b: bigint): bigint {
  if (b === BigInt(0)) return BigInt(0);
  return (a + b - BigInt(1)) / b;
}

/** Quote needed to pull `amount` tokens out of the curve, in quote base units. */
export function quoteInForTokens(vq: bigint, vt: bigint, amount: bigint): bigint {
  if (amount === BigInt(0) || vq === BigInt(0) || amount >= vt) return BigInt(0);
  const k = vq * vt;
  const newVq = divCeil(k, vt - amount);
  return newVq > vq ? newVq - vq : BigInt(0);
}

/** Quote returned for pushing `amount` tokens back into the curve. */
export function quoteOutForTokens(vq: bigint, vt: bigint, amount: bigint): bigint {
  if (amount === BigInt(0) || vt === BigInt(0)) return BigInt(0);
  const k = vq * vt;
  const newVq = divCeil(k, vt + amount);
  return vq > newVq ? vq - newVq : BigInt(0);
}

/** Quote base units per whole token, the same figure the contract's view returns. */
export function priceOf(vq: bigint, vt: bigint): bigint {
  if (vt === BigInt(0)) return BigInt(0);
  return (vq * TOKEN_SCALE) / vt;
}

/** One row of indexer activity, reduced to what the replay needs. */
export interface CurveEvent {
  /** Token base units that moved. */
  amount: number;
  /** True when the event put tokens into circulation (create/buy). */
  isBuy: boolean;
}

export interface CurveState {
  /** Virtual quote reserve now, including everything the curve has raised. */
  vq: bigint;
  /** Virtual token reserve now, everything not yet sold. */
  vt: bigint;
  /** Quote base units per whole token right now. */
  price: bigint;
}

/**
 * Replay the curve from launch. `events` must be oldest first.
 *
 * `create_coin` with a dev buy mints tokens too, so callers must include it —
 * leaving it out understates the state by exactly the dev buy and every later
 * price drifts.
 */
export function replayCurve(
  vq0: bigint,
  vt0: bigint,
  events: CurveEvent[]
): CurveState[] {
  let vq = vq0;
  let vt = vt0;
  const out: CurveState[] = [{ vq, vt, price: priceOf(vq, vt) }];
  for (const e of events) {
    const amount = BigInt(Math.max(0, Math.floor(e.amount)));
    if (amount === BigInt(0)) continue;
    if (e.isBuy) {
      if (amount >= vt) break; // curve sold out; nothing left to price
      vq += quoteInForTokens(vq, vt, amount);
      vt -= amount;
    } else {
      vq -= quoteOutForTokens(vq, vt, amount);
      vt += amount;
    }
    out.push({ vq, vt, price: priceOf(vq, vt) });
  }
  return out;
}

/**
 * The curve's price as whole quote units per whole token.
 *
 * The on-chain price is a raw integer; dividing by the quote asset's decimals
 * is what turns it into a number a reader recognises. `marketCapOf` uses this
 * so the price column, the chart and the market cap can never disagree — they
 * were 10^8 apart when one of them skipped this step.
 */
export function pricePerToken(price: bigint | number, quoteDecimals: number): number {
  return Number(price) / 10 ** quoteDecimals;
}

/**
 * Percent change between two prices.
 *
 * Zero when the reference is unusable, which is the honest answer for a price
 * with nothing to compare against: the row then reads flat instead of showing a
 * number that was never derived from anything.
 */
export function changePct(from: number, to: number): number {
  if (!(from > 0) || !Number.isFinite(from) || !Number.isFinite(to)) return 0;
  return ((to - from) / from) * 100;
}

/** Signed percent, one decimal: "+12.4%", "-3.0%", "0.0%". */
export function formatChange(pct: number): string {
  if (!Number.isFinite(pct)) return "0.0%";
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

/** The colour a change is drawn in: buys green, sells red, flat dim. */
export function changeAccent(pct: number): string {
  if (pct > 0) return "var(--buy)";
  if (pct < 0) return "var(--sell)";
  return "var(--text-dim)";
}

/**
 * Price now against the price the coin opened at, written the way a launch is
 * read: a multiple from 2x up (`2.4x`, `10x`, `100x`), a percentage below that
 * (`+45.2%`). A 100x move as `+9,900.0%` is the same fact, but nobody can
 * compare two of those at a glance; a 1.4x move as a multiple hides how small
 * it is. Null when either end is unusable, so no row shows a made-up ratio.
 */
export function formatFromLaunch(openingPrice: number, nowPrice: number): string | null {
  if (!(openingPrice > 0) || !(nowPrice > 0)) return null;
  const m = nowPrice / openingPrice;
  if (!Number.isFinite(m) || m <= 0) return null;
  if (m >= 2) return `${m >= 10 ? m.toFixed(0) : m.toFixed(1)}x`;
  const pct = (m - 1) * 100;
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

/** Green when the coin is above its opening price, red below, dim when unknown. */
export function fromLaunchAccent(openingPrice: number, nowPrice: number): string {
  if (!(openingPrice > 0) || !(nowPrice > 0)) return "var(--text-dim)";
  return nowPrice >= openingPrice ? "var(--buy)" : "var(--sell)";
}

/**
 * Market cap in whole quote units: price per token times the fixed supply.
 *
 * Takes a number as well as a BigInt on purpose: the price of a curve is worked
 * out in `Number` (see `priceBaseAt`) so that a 6-decimal quote keeps its
 * fraction instead of being rounded to a whole base unit.
 */
export function marketCapOf(price: bigint | number, quoteDecimals: number): number {
  return pricePerToken(price, quoteDecimals) * TOTAL_SUPPLY;
}

/**
 * The flat series a coin that has never traded deserves: its market cap at
 * creation, held all the way to now.
 *
 * A coin launched without an opening buy has an empty trade index, and the page
 * used to answer that with an empty box and "No trades yet" — which reads as a
 * broken chart on a coin somebody just made. There is nothing to invent here:
 * with no fills the price has never moved from the opening reserves, so the
 * market cap really has been this one number since the coin existed. The second
 * point is the current bucket so the line reaches the present.
 *
 * `createdAt` 0 (unknown) starts the line one bucket back rather than at the
 * epoch. Returns empty when the reserves are unknown or a bucket has no length,
 * because then there is no honest number to draw.
 */
export function openingFlatSeries(
  vq0: bigint | number,
  vt0: bigint | number,
  quoteDecimals: number,
  secs: number,
  nowSecs: number,
  createdAt: number
): { time: number; price: number; mcap: number }[] {
  const price = priceBaseAt(vq0, vt0);
  if (!(price > 0) || !(secs > 0)) return [];
  const nowBucket = Math.floor(nowSecs / secs) * secs;
  const created =
    createdAt > 0 ? Math.floor(createdAt / secs) * secs : nowBucket - secs;
  // Both points share a bucket for a coin made in the current one; the chart
  // needs strictly increasing times, so the start is pulled back a bucket.
  const start = Math.min(created, nowBucket - secs);
  const mcap = marketCapOf(price, quoteDecimals);
  return [
    { time: start, price, mcap },
    { time: nowBucket, price, mcap },
  ];
}

/**
 * The price at a point on the curve: quote base units per whole token, in the
 * unit `price_at` reports but WITHOUT its round-down to a whole base unit.
 *
 * That rounding costs an 8-decimal quote (APT) almost nothing and costs a
 * 6-decimal one (a stablecoin) 16% of its value: 4.771 becomes 4. It read as a
 * market cap 16% too low, and every chart point landed on the same integer, so
 * a stablecoin pair drew a flat line. `Number` holds the fraction exactly.
 */
export function priceBaseAt(vq: bigint | number, vt: bigint | number): number {
  const tokens = Number(vt);
  if (!(tokens > 0)) return 0;
  return (Number(vq) * Number(TOKEN_SCALE)) / tokens;
}

/** The same price for a single fill, from the amounts that actually moved. */
export function priceBaseFromAmounts(quoteAmount: number, tokenAmount: number): number {
  if (!(tokenAmount > 0)) return 0;
  return (quoteAmount * Number(TOKEN_SCALE)) / tokenAmount;
}

/**
 * Where a curve stands now: what it opened with, plus everything it has raised,
 * minus everything it has sold. Mirrors the contract's `current_reserves`.
 */
export function reservesNow(
  vq0: bigint | number,
  vt0: bigint | number,
  quoteRaised: number,
  tokensSold: number
): { vq: number; vt: number } {
  return { vq: Number(vq0) + quoteRaised, vt: Number(vt0) - tokensSold };
}

/** Timeframe buckets, in seconds, matching the buttons under the chart. */
export const TIMEFRAMES = ["1m", "5m", "15m", "1h", "4h"] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];
export const TIMEFRAME_SECS: Record<Timeframe, number> = {
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "1h": 3600,
  "4h": 14400,
};
