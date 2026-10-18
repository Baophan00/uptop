"use client";

import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import {
  fetchAllCoinsFast,
  fetchFeeModes,
  fetchWindowChanges,
  formatNumber,
  formatPrice,
  formatUsd,
  marketCapUsd,
  type CoinListItem,
  type WindowChange,
} from "@/lib/data";
import { APT_USD_FALLBACK, fetchAptPriceUsd } from "@/lib/price";
import { feeMode, pctOfBps, testCoinNote, NETWORK_NAME } from "@/lib/config";
import { useAnonymousReads } from "@/lib/use-anonymous-reads";
import { CoinIcon } from "@/components/CoinIcon";
import { changeAccent, changePct, formatChange, formatFromLaunch, fromLaunchAccent } from "@/lib/curve";

export default function CoinBoard({
  showHeading = true,
}: {
  /** Off when the board sits under a page that already renders its own title. */
  showHeading?: boolean;
} = {}) {
  const [coins, setCoins] = useState<CoinListItem[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [sortBy, setSortBy] = useState<"mcap" | "volume" | "newest">("mcap");
  /// How the coins are drawn: the table, or cards. The choice sticks, so a
  /// reload keeps whichever view you picked.
  const [view, setView] = useState<"list" | "grid">("list");
  useEffect(() => {
    try {
      const saved = localStorage.getItem("uptop.explore.view");
      if (saved === "grid" || saved === "list") setView(saved);
    } catch {
      /* private mode: keep the default */
    }
  }, []);
  /** One shape on a phone. The two views draw the same numbers twice, and the
   *  toggle costs a row in a toolbar that has none to spare; the cards are the
   *  readable shape on a narrow screen, so a phone always gets them. The saved
   *  choice is left untouched, so a desktop still opens whatever was picked. */
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 639px)");
    const apply = () => {
      if (mq.matches) setView("grid");
    };
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);

  const pickView = (next: "list" | "grid") => {
    setView(next);
    try {
      localStorage.setItem("uptop.explore.view", next);
    } catch {
      /* private mode: the choice lasts this session only */
    }
  };
  /**
   * Show only graduated coins. It narrows the list on top of the chosen sort
   * rather than replacing it, so "graduated, biggest first" is two clicks and
   * the sort buttons keep their own state.
   */
  const [graduatedOnly, setGraduatedOnly] = useState(false);
  const [page, setPage] = useState(1);
  /** Coins per page. The card grid lays out three to a row on a wide screen, so
   *  it takes 21 to fill seven rows instead of leaving the last cell empty; the
   *  list keeps the round 20. */
  const PAGE_SIZE = view === "grid" ? 21 : 20;

  /**
   * Each coin's fee destination, in ONE batch read for whatever the board is
   * showing: the mode is what decides who a coin's fee pays, so the board says
   * it instead of leaving it to be discovered on the coin's own page. Read from
   * the contract, never inferred from the numbers.
   */
  const [modes, setModes] = useState<Record<string, number>>({});
  /**
   * True once reads run anonymously. The two per-row reads below — the fee tag
   * and the 24h change — cost one call each, and the anonymous budget is small
   * enough that paying for them starves the list itself. They are dropped first;
   * the list never is.
   */
  const anonymous = useAnonymousReads();
  useEffect(() => {
    const addresses = coins.map((c) => c.address);
    if (!addresses.length || anonymous) return;
    let alive = true;
    // One read for the whole page: the contract answers a list of coins, so the
    // board no longer pays one call per row for a label.
    fetchFeeModes(addresses)
      .then((next) => {
        if (alive) setModes(next);
      })
      .catch(() => {
        /* A label, not a number: if the read fails the tag is simply omitted. */
      });
    return () => {
      alive = false;
    };
  }, [coins, anonymous]);

  /**
   * The change per row, filled in below once the page's rows are known.
   *
   * The chain keeps no historic price, so the reference is the fill before the
   * window opened, or the price the coin opened at when it is younger than that
   * (and then the label says so rather than passing minutes off as a day). Read
   * for the visible page only: one call per row, and a reader looking at twenty
   * rows does not need the other twenty read as well.
   */
  const [changes, setChanges] = useState<Record<string, WindowChange>>({});

  /** The coin's fee destination, as a small tag beside its name. */
  const modeTag = (c: CoinListItem) => {
    const m = modes[c.address];
    if (typeof m !== "number" || !Number.isFinite(m)) return null;
    return (
      <span className="fee-tag shrink-0 whitespace-nowrap rounded border px-1 py-0.5 text-[10px] font-medium">
        {feeMode(m).label}
      </span>
    );
  };

  /** APT/USD, for converting APT-quoted market caps to dollars. */
  const [aptUsd, setAptUsd] = useState(APT_USD_FALLBACK);

  const load = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const real = await fetchAllCoinsFast();
      setCoins(real);
    } catch (e) {
      console.error("Failed to load coins:", e);
      setError(`Failed to load coins from ${NETWORK_NAME}. Retrying…`);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    // Read once on mount, then poll slowly. The board only needs to look live,
    // and slower polling keeps the shared RPC budget for the trade pages.
    //
    // Without a key there is no budget to poll with. The node's anonymous
    // allowance is 25,000 compute units per 300 seconds per IP, which measured
    // out to SIX view calls — three board loads. A poll would spend the window on
    // repeats and leave the page dead, so in that mode the board reads once and
    // refreshes only when the reader asks (the Retry button) or the filters
    // change. Stale beats dead.
    load();
    if (anonymous) return;
    const id = setInterval(load, 60_000);
    return () => clearInterval(id);
  }, [load, anonymous]);

  /** APT/USD for the market-cap column. Refreshed a minute at a time. */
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

  useEffect(() => {
    setPage(1);
  }, [search, sortBy, graduatedOnly]);

  /**
   * A handed-over coin's market cap and volume come from the venue it trades on
   * now: the contract's own price and volume stopped moving when the liquidity
   * left. The board is a market view, so it reads the venue's numbers here.
   */
  const mcapOf = (c: CoinListItem) =>
    marketCapUsd(
      c.quote,
      c.venue && c.venue.price > 0 ? c.venue.price * 1_000_000_000 : c.marketCap,
      aptUsd
    );
  const volumeOf = (c: CoinListItem) => c.volume + (c.venue?.volume ?? 0);
  const tradesOf = (c: CoinListItem) => c.tradeCount + (c.venue?.trades ?? 0);

  const filtered = coins
    .filter((c) => !graduatedOnly || c.migrated)
    .filter(
      (c) =>
        c.name.toLowerCase().includes(search.toLowerCase()) ||
        c.symbol.toLowerCase().includes(search.toLowerCase())
    )
    .sort((a, b) => {
      if (sortBy === "volume") return volumeOf(b) - volumeOf(a);
      // Newest first, from the chain's own creation time: the board's own rank
      // is a market-cap order, so it cannot stand in for this.
      if (sortBy === "newest") return b.createdAt - a.createdAt;
      // Sorting by USD keeps the order meaningful across APT- and USDC-quoted
      // coins, which are not directly comparable in their own units.
      return mcapOf(b) - mcapOf(a);
    });

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  // Clamped: switching between the list and the grid changes the page size, and
  // the page number can then point past the end.
  const currentPage = Math.min(page, totalPages);
  const paginated = filtered.slice(
    (currentPage - 1) * PAGE_SIZE,
    currentPage * PAGE_SIZE,
  );

  /**
   * The 24h change for the rows on screen, from ONE read of their fills: the
   * contract answers a list, so a page of twenty rows is one call, not twenty.
   * Nothing is drawn until that read lands, so no row ever shows a number that
   * is not there yet.
   */
  const pageKey = paginated.map((c) => `${c.address}:${c.price}`).join(",");
  useEffect(() => {
    const rows = paginated.filter((c) => !c.migrated);
    if (!rows.length || anonymous) return;
    let alive = true;
    fetchWindowChanges(
      rows.map((c) => ({
        address: c.address,
        openingPrice: c.openingPrice,
        price: c.price,
        createdAt: c.createdAt,
        quoteDecimals: c.quoteDecimals,
      }))
    ).then((next: Record<string, WindowChange>) => {
      if (!alive) return;
      setChanges((prev) => ({ ...prev, ...next }));
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageKey, anonymous]);

  /**
   * A row's change, written as `24h +5.5%`: the window first, the move beside
   * it, green when it is up and red when it is down.
   *
   * A coin younger than the window has no price from 24 hours ago, so its move
   * is measured from the price it opened at. The label still reads 24h, because
   * that is the question the number answers, and the cell's tooltip says which
   * of the two it was rather than leaving a reader to assume a day of trading
   * that never happened.
   */
  const changeCell = (c: CoinListItem) => {
    if (c.migrated) return null;
    const ch = changes[c.address];
    if (!ch) return null;
    return (
      <span
        className="inline-flex shrink-0 items-baseline gap-1 font-mono text-[11px] tabular-nums"
        title={
          ch.exact
            ? "Price now against the price 24 hours ago, from the coin's own fills."
            : "Price now against the price this coin opened at: it is younger than 24 hours."
        }
      >
        <span className="text-[10px] text-[var(--text-dim)]">24h</span>
        <span style={{ color: changeAccent(ch.pct) }}>{formatChange(ch.pct)}</span>
      </span>
    );
  };

  /**
   * The move since launch, read beside the price: a multiple from 2x up, a
   * percentage below that. It uses the same price the row prints, so a coin
   * handed to a venue follows that venue rather than the frozen curve.
   */
  const launchCell = (c: CoinListItem) => {
    const p = c.venue && c.venue.price > 0 ? c.venue.price : c.price;
    const text = formatFromLaunch(c.openingPrice, p);
    if (!text) return null;
    return (
      <span
        className="inline-flex shrink-0 items-baseline gap-1 font-mono text-[11px] tabular-nums"
        title="Price now against the price this coin opened at: a multiple from 2x up, the percentage below that."
      >
        <span className="text-[10px] text-[var(--text-dim)]">launch</span>
        <span style={{ color: fromLaunchAccent(c.openingPrice, p) }}>{text}</span>
      </span>
    );
  };

  const totalMc = coins.reduce((s, c) => s + mcapOf(c), 0);
  const totalVol = coins.reduce((s, c) => s + volumeOf(c), 0);
  const totalTraders = coins.reduce((s, c) => s + c.traders, 0);

  /** The board always mixes quote assets, so the USD sum needs a note. */
  const mcapNote = coins.some((c) => c.quote === 1)
    ? `APT coins converted at $${aptUsd.toFixed(2)}/APT`
    : "quoted in USDC";

  return (
    <section className="border-t border-[var(--border)]">
      <div className={`max-w-6xl mx-auto px-6 ${showHeading ? "py-24" : "pb-24 pt-10"}`}>
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 mb-10">
          {showHeading && (
            <div>
              <h2 className="font-display text-4xl font-bold text-[var(--text)] mb-2">
                Explore coins
              </h2>
              <p className="text-[var(--text-muted)]">
                Live on-chain data from {NETWORK_NAME}. Market caps are quoted in
                dollars.
              </p>
            </div>
          )}
          <div className="board-toolbar flex items-center gap-3">
            {/* Same coins, two shapes: the table for comparing numbers, cards
                for browsing. Neither replaces the other. */}
            <div className="board-views flex items-center gap-1">
              {(
                [
                  ["list", "List", "▤"],
                  ["grid", "Cards", "⊞"],
                ] as const
              ).map(([key, label, icon]) => (
                <button
                  key={key}
                  onClick={() => pickView(key)}
                  aria-pressed={view === key}
                  title={`${label} view`}
                  className={`px-3 py-2 text-xs rounded-lg whitespace-nowrap transition-all ${
                    view === key
                      ? "bg-[var(--text)] text-[var(--bg)] font-medium"
                      : "bg-[var(--card-hover)] text-[var(--text-muted)] hover:text-[var(--text)]"
                  }`}
                >
                  <span aria-hidden>{icon}</span>
                  <span className="ml-1.5 hidden sm:inline">{label}</span>
                </button>
              ))}
            </div>
            <span className="h-5 w-px bg-[var(--border)]" aria-hidden />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search…"
              className="board-search input text-sm py-2 w-48"
            />
            <div className="board-sorts flex items-center gap-1">
              {(
                [
                  ["mcap", "Market Cap"],
                  ["volume", "Volume"],
                  ["newest", "Newest"],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  onClick={() => setSortBy(key)}
                  className={`px-3 py-2 text-xs rounded-lg whitespace-nowrap transition-all ${
                    sortBy === key
                      ? "bg-[var(--text)] text-[var(--bg)] font-medium"
                      : "bg-[var(--card-hover)] text-[var(--text-muted)] hover:text-[var(--text)]"
                  }`}
                >
                  {label}
                </button>
              ))}
              {/* A filter, not a sort: it narrows the list on top of the chosen
                  order. The mint weight is the one the Graduated badge uses on
                  a row, so the two read as the same idea. */}
              <span className="mx-0.5 h-5 w-px bg-[var(--border)]" aria-hidden />
              <button
                onClick={() => setGraduatedOnly((v) => !v)}
                aria-pressed={graduatedOnly}
                className={`px-3 py-2 text-xs rounded-lg whitespace-nowrap transition-all ${
                  graduatedOnly
                    ? "bg-[var(--buy)]/20 text-[var(--buy)] font-medium"
                    : "bg-[var(--card-hover)] text-[var(--text-muted)] hover:text-[var(--text)]"
                }`}
              >
                Graduated
              </button>
            </div>
          </div>
        </div>

        {/* Stats */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mb-8">
          <StatCard
            label="Coins created"
            value={formatNumber(coins.length)}
            accent="var(--text)"
          />
          <StatCard
            label="Market cap (sum)"
            value={formatUsd(totalMc)}
            accent="var(--text)"
            title={mcapNote}
          />
          <StatCard
            label="Volume (sum)"
            value={formatNumber(totalVol)}
            accent="var(--text)"
          />
          <StatCard
            label="Trades"
            value={formatNumber(totalTraders)}
            accent="var(--text)"
          />
        </div>

        {/* Table, or cards: the same rows, the same numbers. */}
        <div className="panel overflow-hidden">
          {view === "grid" ? (
            <div className="p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {isLoading ? (
                <div className="col-span-full py-16 flex items-center justify-center gap-3 text-[var(--text-muted)] text-sm">
                  <svg className="w-5 h-5 animate-spin" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                  </svg>
                  Reading from {NETWORK_NAME}…
                </div>
              ) : error ? (
                <div className="col-span-full py-16 text-center">
                  <p className="text-red-500 text-sm mb-3">{error}</p>
                  <button onClick={load} className="btn btn-secondary">
                    Retry
                  </button>
                </div>
              ) : filtered.length === 0 ? (
                <div className="col-span-full py-16 text-center">
                  <div className="text-4xl mb-3">
                    {graduatedOnly && !search ? "◎" : "◈"}
                  </div>
                  <p className="font-display text-lg text-[var(--text)] mb-1">
                    {search
                      ? "No coins match your search"
                      : graduatedOnly
                        ? "No graduated coins yet"
                        : "No coins created yet"}
                  </p>
                  <p className="text-sm text-[var(--text-muted)] mb-5">
                    {search
                      ? "Try a different name or ticker."
                      : graduatedOnly
                        ? "A coin lands here once its curve sells out and opens its pool."
                        : `Be the first. Create a meme coin on ${NETWORK_NAME}.`}
                  </p>
                  {!search && !graduatedOnly && (
                    <Link href="/create" className="btn btn-primary inline-block">
                      Create a coin
                    </Link>
                  )}
                </div>
              ) : (
                paginated.map((c) => (
                  <Link
                    key={c.address}
                    href={`/token?address=${c.address}`}
                    className="panel block p-4 hover:bg-[var(--card-hover)] transition-colors"
                  >
                    <div className="flex items-center gap-3 mb-4">
                      <CoinIcon iconUri={c.iconUri} symbol={c.symbol} size={44} />
                      <div className="min-w-0">
                        <div className="font-display font-semibold text-sm text-[var(--text)]">
                          {c.name}
                          {testCoinNote(c.address) && (
                            <span className="ml-2 align-middle rounded border border-[var(--border)] px-1 py-0.5 text-[10px] font-normal text-[var(--text)]/60">
                              test
                            </span>
                          )}
                        </div>
                        <div className="font-mono text-xs text-[var(--text-muted)]">
                          ${c.symbol}
                        </div>
                      </div>
                      <span className="ml-auto font-mono text-xs text-[var(--text-dim)]">
                        #{c.rank}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-3 mb-4">
                      <div>
                        <div className="font-mono text-[10px] uppercase tracking-wider text-[var(--text-dim)]">
                          Price
                        </div>
                        <div className="font-mono text-sm text-[var(--text)]">
                          {formatPrice(
                            c.venue && c.venue.price > 0 ? c.venue.price : c.price,
                          )}{" "}
                          {c.quoteSymbol}
                        </div>
                        {changeCell(c)}
                        <div className="mt-0.5">{launchCell(c)}</div>
                      </div>
                      <div>
                        <div className="font-mono text-[10px] uppercase tracking-wider text-[var(--text-dim)]">
                          MCap
                        </div>
                        <div className="font-mono text-sm text-[var(--text)]">
                          {formatUsd(mcapOf(c))}
                        </div>
                      </div>
                      <div>
                        <div className="font-mono text-[10px] uppercase tracking-wider text-[var(--text-dim)]">
                          Volume
                        </div>
                        <div className="font-mono text-sm text-[var(--text)]">
                          {formatNumber(volumeOf(c))} {c.quoteSymbol}
                        </div>
                      </div>
                      {/* The fee destination sits here, on the row that has room
                          for it, rather than beside the name. */}
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-mono text-[10px] uppercase tracking-wider text-[var(--text-dim)]">
                            Trades
                          </div>
                          <div className="font-mono text-sm text-[var(--text)]">
                            {formatNumber(tradesOf(c))}
                          </div>
                        </div>
                        {modeTag(c)}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <div className="flex-1 h-2 bg-[var(--border)] rounded-full overflow-hidden">
                        <div
                          className="h-full rounded-full bg-[var(--aptos)]"
                          style={{ width: `${c.bondingProgress}%` }}
                        />
                      </div>
                      <span className="font-mono text-xs text-[var(--text-dim)] w-10 text-right">
                        {c.migrated ? "100%" : `${c.bondingProgress.toFixed(1)}%`}
                      </span>
                    </div>
                    {c.migrated && (
                      <div className="font-mono text-[10px] uppercase tracking-wider text-[var(--buy)] mt-3">
                        Graduated
                      </div>
                    )}
                  </Link>
                ))
              )}
            </div>
          ) : (
          <div className="coin-table-wrap overflow-x-auto">
            <table className="coin-table w-full">
              <thead>
                <tr className="border-b border-[var(--border)]">
                  <Th className="text-center">#</Th>
                  <Th className="text-left">Coin</Th>
                  <Th className="text-center w-28">Fee</Th>
                  <Th className="text-center">Price</Th>
                  <Th className="text-center">MCap</Th>
                  <Th className="text-center">Volume</Th>
                  <Th className="text-center">Trades</Th>
                  <Th className="text-center w-36">Curve</Th>
                </tr>
              </thead>
              <tbody>
                {isLoading ? (
                  <tr>
                    <td colSpan={8} className="py-16">
                      <div className="flex items-center justify-center gap-3 text-[var(--text-muted)] text-sm">
                        <svg className="w-5 h-5 animate-spin" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                        </svg>
                        Reading from {NETWORK_NAME}…
                      </div>
                    </td>
                  </tr>
                ) : error ? (
                  <tr>
                    <td colSpan={8} className="py-16 text-center">
                      <p className="text-red-500 text-sm mb-3">{error}</p>
                      <button onClick={load} className="btn btn-secondary">Retry</button>
                    </td>
                  </tr>
                ) : filtered.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-16 text-center">
                      <div className="text-4xl mb-3">{graduatedOnly && !search ? "◎" : "◈"}</div>
                      <p className="font-display text-lg text-[var(--text)] mb-1">
                        {search
                          ? "No coins match your search"
                          : graduatedOnly
                            ? "No graduated coins yet"
                            : "No coins created yet"}
                      </p>
                      <p className="text-sm text-[var(--text-muted)] mb-5">
                        {search
                          ? "Try a different name or ticker."
                          : graduatedOnly
                            ? "A coin lands here once its curve sells out and opens its pool."
                            : `Be the first. Create a meme coin on ${NETWORK_NAME}.`}
                      </p>
                      {!search && !graduatedOnly && (
                        <Link
                          href="/create"
                          className="btn btn-primary inline-block"
                        >
                          Create a coin
                        </Link>
                      )}
                    </td>
                  </tr>
                ) : (
                  paginated.map((c) => (
                    <tr
                      key={c.address}
                      className="border-b border-[var(--border)] hover:bg-[var(--card-hover)] transition-colors"
                    >
                      <td className="py-3 px-3 text-center">
                        <span className="font-mono text-sm text-[var(--text-dim)]">
                          {c.rank}
                        </span>
                      </td>
                      <td className="py-3 px-3">
                        <Link
                          href={`/token?address=${c.address}`}
                          className="flex items-center gap-3 group"
                        >
                          <CoinIcon
                            iconUri={c.iconUri}
                            symbol={c.symbol}
                            size={40}
                          />
                          <div className="min-w-0">
                            <div className="font-display font-semibold text-sm text-[var(--text)] group-hover:text-[var(--text)] transition-colors">
                              {c.name}
                              {testCoinNote(c.address) && (
                                <span className="ml-2 align-middle rounded border border-[var(--border)] px-1 py-0.5 text-[10px] font-normal text-[var(--text)]/60">
                                  test
                                </span>
                              )}
                            </div>
                            {/* The ticker sits in a fixed slot so the pill
                                after it starts at the same x on every row: the
                                label beside a short name and the label beside a
                                long one read as one column. */}
                            <div className="flex items-center gap-2 font-mono text-xs text-[var(--text-muted)]">
                              <span className="w-[54px] shrink-0">${c.symbol}</span>
                              {modeTag(c)}
                            </div>
                          </div>
                          {/* The 24h move rides the name's line, in a slot of its
                              own width so it never pushes the name around as it
                              arrives, and beside the name it is about. */}
                          <span className="ml-auto w-[80px] self-start pt-0.5 text-right">
                            {changeCell(c)}
                          </span>
                        </Link>
                      </td>
                      {/* The coin's own fee, as a percentage: the column says
                          "Fee" and now shows one. The destination it pays sits
                          beside the ticker instead, so nothing reads as a rate
                          when it is a place. */}
                      <td className="py-3 px-3 text-center font-mono text-sm text-[var(--text)]">
                        {pctOfBps(c.feeBps)}%
                      </td>
                      <td className="py-3 px-3 text-center font-mono text-sm whitespace-nowrap text-[var(--text)]">
                        <div>
                          {formatPrice(c.venue && c.venue.price > 0 ? c.venue.price : c.price)}{" "}
                          {c.quoteSymbol}
                        </div>
                        <div className="mt-0.5 flex justify-center">{launchCell(c)}</div>
                      </td>
                      <td
                        className="py-3 px-3 text-center font-mono text-sm whitespace-nowrap text-[var(--text)]"
                        title={
                          c.quote === 1
                            ? `converted at $${aptUsd.toFixed(2)}/APT`
                            : "quoted in USDC"
                        }
                      >
                        {formatUsd(mcapOf(c))}
                      </td>
                      <td className="py-3 px-3 text-center font-mono text-sm whitespace-nowrap text-[var(--text)]">
                        {formatNumber(volumeOf(c))} {c.quoteSymbol}
                      </td>
                      <td className="py-3 px-3 text-center font-mono text-sm text-[var(--text)]">
                        {formatNumber(tradesOf(c))}
                      </td>
                      <td className="py-3 px-3">
                        <div className="flex items-center justify-center gap-2">
                          <div className="w-16 h-2 bg-[var(--border)] rounded-full overflow-hidden">
                            <div
                              className={`h-full rounded-full ${
                                "bg-[var(--aptos)]"
                              }`}
                              style={{
                                width: `${c.bondingProgress}%`,
                              }}
                            />
                          </div>
                          <span className="font-mono text-xs text-[var(--text-dim)] w-10 text-right">
                            {c.migrated
                              ? "100%"
                              : `${c.bondingProgress.toFixed(1)}%`}
                          </span>
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          )}
          {/* Pagination */}
          {totalPages > 1 && (
            <div className="flex items-center justify-center gap-2 mt-4">
              <button
                onClick={() => setPage(1)}
                disabled={currentPage === 1}
                className="px-3 py-1.5 text-xs rounded-lg bg-[var(--card-hover)] text-[var(--text-muted)] disabled:opacity-30 hover:text-[var(--text)]"
              >
                First
              </button>
              <button
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={currentPage === 1}
                className="px-3 py-1.5 text-xs rounded-lg bg-[var(--card-hover)] text-[var(--text-muted)] disabled:opacity-30 hover:text-[var(--text)]"
              >
                Prev
              </button>
              <span className="text-xs text-[var(--text-dim)] px-2">
                {currentPage} / {totalPages}
              </span>
              <button
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                disabled={currentPage === totalPages}
                className="px-3 py-1.5 text-xs rounded-lg bg-[var(--card-hover)] text-[var(--text-muted)] disabled:opacity-30 hover:text-[var(--text)]"
              >
                Next
              </button>
              <button
                onClick={() => setPage(totalPages)}
                disabled={currentPage === totalPages}
                className="px-3 py-1.5 text-xs rounded-lg bg-[var(--card-hover)] text-[var(--text-muted)] disabled:opacity-30 hover:text-[var(--text)]"
              >
                Last
              </button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function StatCard({
  label,
  value,
  accent,
  title,
}: {
  label: string;
  value: string;
  accent: string;
  title?: string;
}) {
  return (
    <div className="stat-card p-4" title={title}>
      <div className="font-mono text-xl font-bold" style={{ color: accent }}>
        {value}
      </div>
      <div className="text-xs text-[var(--text-muted)] mt-1">{label}</div>
    </div>
  );
}

function Th({
  children,
  className = "",
  title,
}: {
  children: React.ReactNode;
  className?: string;
  title?: string;
}) {
  return (
    <th
      title={title}
      className={`py-3 px-3 text-xs font-medium text-[var(--text-muted)] uppercase tracking-wider ${className}`}
    >
      {children}
    </th>
  );
}
