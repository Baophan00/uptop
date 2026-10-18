"use client";

import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import {
  fetchAllCoins,
  fetchPoolState,
  formatNumber,
  formatPrice,
  formatUsd,
  marketCapUsd,
  type CoinListItem,
  type CoinPool,
} from "@/lib/data";
import { APT_USD_FALLBACK, fetchAptPriceUsd } from "@/lib/price";
import { fetchVenueFor, type VenueView } from "@/lib/venues";

/**
 * Graduated coins: the ones whose curve has sold out and whose liquidity now
 * sits in a pool inside the contract. Every reserve shown here is read from
 * the contract's own pool views, and only for the coins already known to be
 * graduated, so the board itself never pays a per-coin call.
 */
export default function MigratedPage() {
  const [coins, setCoins] = useState<CoinListItem[]>([]);
  /** Pool reserves and price per graduated coin, keyed by token address. */
  const [pools, setPools] = useState<Record<string, CoinPool | null>>({});
  /**
   * The venue holding a coin's liquidity, when it was handed over. Keyed by
   * coin address, null for a coin whose pool is still the contract's own.
   */
  const [venues, setVenues] = useState<Record<string, VenueView | null>>({});
  const [isLoading, setIsLoading] = useState(true);
  /** APT/USD, for converting APT-quoted market caps to dollars. */
  const [aptUsd, setAptUsd] = useState(APT_USD_FALLBACK);
  /** Set when the chain read failed, so an empty list is never mistaken for "nothing graduated". */
  const [loadError, setLoadError] = useState("");

  const load = useCallback(async () => {
    setIsLoading(true);
    setLoadError("");
    try {
      const all = await fetchAllCoins();
      // `migrated` is the graduated flag the board already carries from
      // `curves_page`; no extra per-coin call is needed to find these.
      const graduated = all.filter((c) => c.migrated);
      setCoins(graduated);

      // Read each graduated coin's pool reserves and price. This page lists
      // only graduated coins, so these reads are bounded by how many coins
      // have actually sold out, not by the size of the whole board.
      const entries = await Promise.all(
        graduated.map(
          async (c) =>
            [c.address, await fetchPoolState(c.address, c.quoteDecimals)] as const
        )
      );
      setPools(Object.fromEntries(entries));

      // And whether each one's liquidity is still here at all. A graduated
      // coin whose pool was handed to a venue reads as an empty pool in the
      // contract, which is not the same thing as having none: the venue holds
      // it, and this is where the row finds out.
      const venueEntries = await Promise.all(
        graduated.map(
          async (c) =>
            [c.address, await fetchVenueFor(c.address, c.quoteMeta, c.quoteDecimals)] as const
        )
      );
      setVenues(Object.fromEntries(venueEntries));
    } catch (e) {
      // A failed read is not "no graduated coins". Keep the last good list and
      // say the read failed, with a retry, instead of showing an empty board.
      console.error("Failed to load graduated coins:", e);
      setLoadError(e instanceof Error ? e.message : "Could not read the chain.");
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const id = setInterval(load, 15_000);
    return () => clearInterval(id);
  }, [load]);

  /** APT/USD for the market-cap figures. Refreshed a minute at a time. */
  useEffect(() => {
    let alive = true;
    const tick = () =>
      fetchAptPriceUsd().then((p) => {
        if (alive) setAptUsd(p);
      });
    tick();
    const id = setInterval(tick, 60_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  return (
    <main className="max-w-6xl mx-auto px-6 py-12">
      <h1 className="font-display text-4xl font-bold text-[var(--text)] mb-2">Graduated</h1>
      <p className="text-[var(--text-muted)] mb-10">
        Coins whose curve has sold out, so buying and selling both continue. Most trade
        against a pool held on Uptop; the ones moved to a public DEX trade
        there instead, and say so.
      </p>

      {isLoading ? (
        <div className="flex items-center justify-center gap-3 py-24 text-[var(--text-muted)]">
          <svg className="w-5 h-5 animate-spin" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
          </svg>
          Loading…
        </div>
      ) : loadError && coins.length === 0 ? (
        <div className="text-center py-24">
          <div className="text-5xl mb-4 text-red-400">!</div>
          <p className="font-display text-lg text-[var(--text)] mb-1">Could not read the chain</p>
          <p className="text-sm text-[var(--text-muted)] mb-5 max-w-md mx-auto break-words">{loadError}</p>
          <button onClick={() => load()} className="btn btn-primary px-4 py-2 text-sm">
            Try again
          </button>
        </div>
      ) : coins.length === 0 ? (
        <div className="text-center py-24">
          <div className="text-5xl mb-4">◎</div>
          <p className="font-display text-lg text-[var(--text)] mb-1">No graduated coins yet</p>
          <p className="text-sm text-[var(--text-muted)]">
            A coin appears here once its curve sells out and opens its pool.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {coins.map((c) => {
            const pool = pools[c.address] ?? null;
            const venue = venues[c.address] ?? null;
            /**
             * Where this coin's liquidity actually is. A handed-over coin's
             * contract pool is empty, so the venue's numbers are the market;
             * otherwise it is the contract's own pool, and the board's price is
             * the last fallback while the pool read is still in flight.
             */
            const quoteReserve = venue ? venue.quote : pool?.quote ?? 0;
            const tokenReserve = venue ? venue.tokens : pool?.tokens ?? 0;
            const price = venue ? venue.price : pool?.price ?? c.price;
            return (
              <Link
                key={c.address}
                href={`/token?address=${c.address}`}
                className="panel p-5 hover:border-[var(--primary)]/50 transition-all"
              >
                <div className="flex items-center gap-3 mb-4">
                  <div className="w-12 h-12 rounded-full bg-[var(--card-hover)] border border-[var(--border)] flex items-center justify-center shrink-0">
                    {c.iconUri ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={c.iconUri} alt={c.symbol} className="w-full h-full rounded-full object-cover" />
                    ) : (
                      <span className="font-mono text-[var(--text-muted)] text-sm">{c.symbol.slice(0, 3)}</span>
                    )}
                  </div>
                  <div>
                    <div className="font-display font-semibold text-[var(--text)]">{c.name}</div>
                    <div className="font-mono text-xs text-[var(--text-muted)]">${c.symbol}</div>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3 text-sm">
                  <div>
                    <div className="text-xs text-[var(--text-muted)]">{venue ? "DEX price" : "Pool price"}</div>
                    <div className="font-mono text-[var(--text)]">{formatPrice(price)} {c.quoteSymbol}</div>
                  </div>
                  <div>
                    <div className="text-xs text-[var(--text-muted)]">MCap</div>
                    <div className="font-mono text-[var(--text)]">
                      {formatUsd(
                        marketCapUsd(
                          c.quote,
                          // Supply is fixed at 1B, so the market cap follows
                          // whichever price the row is showing.
                          venue && price > 0 ? price * 1_000_000_000 : c.marketCap,
                          aptUsd
                        )
                      )}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-[var(--text-muted)]">{venue ? "DEX" : "Pool"} {c.quoteSymbol} reserve</div>
                    <div className="font-mono text-[var(--text)]">
                      {venue || pool ? `${formatNumber(quoteReserve)} ${c.quoteSymbol}` : "reading…"}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-[var(--text-muted)]">{venue ? "DEX" : "Pool"} {c.symbol} reserve</div>
                    <div className="font-mono text-[var(--text)]">
                      {venue || pool ? `${formatNumber(tokenReserve)} ${c.symbol}` : "reading…"}
                    </div>
                  </div>
                </div>
                <div className="mt-3 pt-3 border-t border-[var(--border)] flex items-center justify-between gap-2">
                  <span className="text-xs px-2 py-0.5 rounded-full bg-[var(--buy)]/20 text-[var(--buy)]">Graduated</span>
                  <span className="text-[11px] text-[var(--text-muted)]">
                    {venue ? "Liquidity on a public DEX" : "Liquidity locked on Uptop"}
                  </span>
                </div>
              </Link>
            );
          })}
        </div>
      )}
    </main>
  );
}
