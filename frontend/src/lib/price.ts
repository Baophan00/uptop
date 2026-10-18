"use client";

/**
 * APT/USD price.
 *
 * Market cap is quoted in dollars, so every APT-denominated figure needs a
 * price. Four public endpoints are tried in order and the first that parses a
 * positive number wins; the result is cached in memory for a minute so the
 * page's 10s poll does not hammer them. {@link APT_USD_FALLBACK} guarantees the
 * UI never renders NaN even when every source is unreachable — and, because it
 * is used as the initial value everywhere, a page can render its market cap
 * immediately and upgrade to the live price when this resolves.
 */

/** Last-known APT/USD, used until a live price arrives and if every source fails. */
export const APT_USD_FALLBACK = 0.81;

/** How long a fetched price is reused before another attempt is made. */
const CACHE_MS = 60_000;

interface PriceSource {
  url: string;
  parse: (json: unknown) => number;
}

/** `Number(x)` that also tolerates a missing field (returns NaN, then dropped). */
const num = (v: unknown): number => (typeof v === "number" ? v : Number(v));

const SOURCES: PriceSource[] = [
  {
    // { aptos: { usd: 0.809 } }
    url: "https://api.coingecko.com/api/v3/simple/price?ids=aptos&vs_currencies=usd",
    parse: (j) => num((j as { aptos?: { usd?: unknown } })?.aptos?.usd),
  },
  {
    // { price: "0.8094" }
    url: "https://api.binance.com/api/v3/ticker/price?symbol=APTUSDT",
    parse: (j) => num((j as { price?: unknown })?.price),
  },
  {
    // { data: [ { last: "0.8095" } ] }
    url: "https://www.okx.com/api/v5/market/ticker?instId=APT-USDT",
    parse: (j) => num((j as { data?: Array<{ last?: unknown }> })?.data?.[0]?.last),
  },
  {
    // { data: { amount: "0.80885" } }
    url: "https://api.coinbase.com/v2/prices/APT-USD/spot",
    parse: (j) => num((j as { data?: { amount?: unknown } })?.data?.amount),
  },
];

let cache: { price: number; at: number } | null = null;

/** The most recent price seen, or the constant. Synchronous, never throws. */
export function aptPriceUsdSync(): number {
  return cache?.price ?? APT_USD_FALLBACK;
}

async function trySource(src: PriceSource): Promise<number | null> {
  try {
    const res = await fetch(src.url, { headers: { accept: "application/json" } });
    if (!res.ok) return null;
    const price = src.parse(await res.json());
    return Number.isFinite(price) && price > 0 ? price : null;
  } catch {
    return null;
  }
}

/**
 * The current APT/USD price. Never rejects: on total failure it returns the
 * last good value, or {@link APT_USD_FALLBACK} when there has never been one.
 */
export async function fetchAptPriceUsd(): Promise<number> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.price;

  for (const src of SOURCES) {
    const price = await trySource(src);
    if (price !== null) {
      cache = { price, at: Date.now() };
      return price;
    }
  }
  // Every source down: serve the last good price, else the constant. The cache
  // timestamp is deliberately not refreshed, so the next call retries.
  return cache?.price ?? APT_USD_FALLBACK;
}
