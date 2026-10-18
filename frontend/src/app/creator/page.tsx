"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import Identity from "@/components/Identity";
import { CoinIcon } from "@/components/CoinIcon";
import { useProfiles } from "@/lib/profile";
import {
  fetchAllCoins,
  fetchWalletBalances,
  formatNumber,
  formatPrice,
  formatUsd,
  marketCapUsd,
  timeAgo,
  type CoinListItem,
} from "@/lib/data";
import { batchView } from "@/lib/view";
import { APT_USD_FALLBACK, fetchAptPriceUsd } from "@/lib/price";
import { explorerAccountUrl } from "@/lib/custody";
import {
  NETWORK_LABEL,
  NETWORK_NAME,
  TOKEN_DECIMALS_SCALE,
  destinationBpsFor,
  feeMode,
  formatAmount,
  lp,
  pctOfBps,
  testCoinNote,
} from "@/lib/config";

/**
 * One wallet's page: everything it has created here, and what those coins have
 * paid it.
 *
 * Every figure is read from the contract, never inferred from a coin's name or
 * from what a creator claims about themselves. Where a number is an estimate
 * (the creator-mode share of volume) the card says so, and where the contract
 * only keeps a bounded history (the claims scan) the page says that too.
 */
export default function CreatorPage() {
  return (
    <Suspense fallback={<Fallback />}>
      <CreatorView />
    </Suspense>
  );
}

function CreatorView() {
  const search = useSearchParams();
  const address = useMemo(() => (search.get("address") ?? "").trim(), [search]);

  const [coins, setCoins] = useState<CoinListItem[]>([]);
  const [modes, setModes] = useState<Record<string, { mode: number; accrued: number }>>({});
  const [aptUsd, setAptUsd] = useState(APT_USD_FALLBACK);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const profiles = useProfiles(address ? [address] : []);
  const profile = profiles.get(address.toLowerCase());

  const mine = useMemo(
    () => coins.filter((c) => c.creator.toLowerCase() === address.toLowerCase()),
    [coins, address]
  );

  const load = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      setCoins(await fetchAllCoins(true));
    } catch {
      setError(`Failed to read coins from ${NETWORK_NAME}. Retrying…`);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const id = setInterval(load, 60_000);
    return () => clearInterval(id);
  }, [load]);

  useEffect(() => {
    let alive = true;
    const tick = () => fetchAptPriceUsd().then((p) => alive && setAptUsd(p));
    tick();
    const id = setInterval(tick, 60_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  /**
   * What each of their coins pays and has paid. The mode decides who the fee
   * pays at all: a coin sending its fee to stakers or to a buyback earns its
   * creator nothing, and counting it here would credit them with money that
   * never reached them.
   */
  useEffect(() => {
    if (!mine.length) {
      setModes({});
      return;
    }
    let alive = true;
    batchView<[number | string, string]>(
      lp("fee_destination"),
      mine.map((c) => c.address),
      60_000
    )
      .then((raw: [number | string, string][] | undefined) => {
        if (!alive) return;
        const next: Record<string, { mode: number; accrued: number }> = {};
        mine.forEach((c, i) => {
          const row = raw?.[i];
          if (row) next[c.address] = { mode: Number(row[0]), accrued: Number(row[1]) };
        });
        setModes(next);
      })
      .catch(() => {
        /* a stale mode only hides a label, so the page keeps what it has */
      });
    return () => {
      alive = false;
    };
  }, [mine]);

  /** USDC converted to APT at the live rate, so one column can sum both. */
  const aptValue = (symbol: string, amount: number) =>
    symbol === "APT" || !(aptUsd > 0) ? amount : amount / aptUsd;

  /**
   * What this wallet holds, from one indexer read.
   *
   * The creator page is about a wallet, and a wallet's page that lists what it
   * made but not what it still has is half a page. Balances arrive in base units
   * and are converted here, and the coins it created are matched by their own
   * metadata address, which is the asset type an indexer reports them under.
   */
  const [balances, setBalances] = useState<Record<string, number> | null>(null);

  useEffect(() => {
    if (!address) return;
    let alive = true;
    fetchWalletBalances(address)
      .then((b) => alive && setBalances(b))
      .catch(() => alive && setBalances(null));
    return () => {
      alive = false;
    };
  }, [address]);

  const holdings = useMemo(() => {
    if (!balances) return [];
    const rows: {
      key: string;
      symbol: string;
      name: string;
      iconUri?: string;
      amount: number;
      usd: number;
    }[] = [];
    const apt = (balances["0x1::aptos_coin::aptoscoin"] ?? 0) / 1e8;
    if (apt > 0) {
      rows.push({ key: "apt", symbol: "APT", name: "Aptos", amount: apt, usd: apt * aptUsd });
    }
    for (const c of coins) {
      const raw = balances[c.address.toLowerCase()] ?? 0;
      if (raw <= 0) continue;
      const amount = raw / TOKEN_DECIMALS_SCALE;
      const price = c.venue && c.venue.price > 0 ? c.venue.price : c.price;
      rows.push({
        key: c.address,
        symbol: c.symbol,
        name: c.name,
        iconUri: c.iconUri,
        amount,
        usd: marketCapUsd(c.quote, amount * price, aptUsd),
      });
    }
    return rows.sort((a, b) => b.usd - a.usd).slice(0, 10);
  }, [balances, coins, aptUsd]);

  const totals = useMemo(() => {
    let earned = 0;
    let pending = 0;
    for (const c of mine) {
      if (modes[c.address]?.mode !== 0) continue;
      earned += aptValue(c.quoteSymbol, (c.volume * destinationBpsFor(c.feeBps)) / 10_000);
      pending += aptValue(c.quoteSymbol, c.creatorFees ?? 0);
    }
    return { earned, pending };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mine, modes, aptUsd]);

  const short = address ? `${address.slice(0, 6)}…${address.slice(-4)}` : "";

  return (
    <main className="max-w-6xl mx-auto px-6 py-12">
      <div className="flex items-center gap-2 text-xs text-[var(--text-dim)] mb-6">
        <Link href="/stats" className="underline underline-offset-2 hover:text-[var(--text)]">
          Stats
        </Link>
        <span>/</span>
        <span>Creators</span>
      </div>

      {!address ? (
        <div className="panel-elevated p-8">
          <h1 className="font-display text-2xl font-bold text-[var(--text)] mb-3">
            No wallet given
          </h1>
          <p className="text-sm text-[var(--text-muted)] mb-5">
            This page reads one wallet. Open it from a coin&apos;s creator, or from the
            creators list on the stats page.
          </p>
          <Link href="/stats" className="btn btn-primary inline-block">
            Go to stats
          </Link>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-4 mb-8">
            <Identity address={address} profile={profile} size={56} showAddress />
            <div className="ml-auto flex flex-col items-end gap-1">
              <span className="font-mono text-[10px] uppercase tracking-wider text-[var(--text-dim)]">
                {NETWORK_LABEL}
              </span>
              <a
                href={explorerAccountUrl(address)}
                target="_blank"
                rel="noreferrer"
                className="font-mono text-xs text-[var(--text-muted)] underline underline-offset-2 hover:text-[var(--text)]"
              >
                Open {short} in the explorer
              </a>
            </div>
          </div>

          {error && (
            <div className="mb-6 rounded-lg border border-[var(--border)] bg-[var(--card)] p-3 text-xs text-[var(--text-muted)]">
              {error}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-8">
            <StatCard
              label="Coins created"
              value={formatNumber(mine.length)}
              title="Every coin this wallet launched on this network, from the contract's own creator field."
            />
            <StatCard
              label="Fees earned"
              value={`${formatAmount(totals.earned, 4)} APT`}
              title="The fees these coins have paid this wallet in total: each coin's own rate applied to what it traded, counting only the coins that pay the creator. Pending claim is the part of it still sitting on Uptop."
            />
            <StatCard
              label="Pending claim"
              value={`${formatAmount(totals.pending, 4)} APT`}
              title="Sitting on Uptop, unclaimed, on the coins that pay this wallet."
            />
          </div>

          <h2 className="font-display text-lg font-semibold text-[var(--text)] mb-3">
            Coins created
          </h2>

          {isLoading ? (
            <div className="panel p-10 text-center text-sm text-[var(--text-muted)]">
              Reading from {NETWORK_NAME}…
            </div>
          ) : mine.length === 0 ? (
            <div className="panel p-10 text-center">
              <p className="font-display text-lg text-[var(--text)] mb-2">
                No coin from this wallet
              </p>
              <p className="text-sm text-[var(--text-muted)] mb-5">
                This build reads {NETWORK_NAME}. A wallet that launched on the other network
                shows nothing here.
              </p>
              <Link href="/create" className="btn btn-primary inline-block">
                Create a coin
              </Link>
            </div>
          ) : (
            <div className="panel overflow-x-auto">
              {/* Fixed columns, numbers on the right: every row stacks the same
                  way, so a column can be read down instead of scanned. */}
              <table className="creator-table w-full min-w-[520px] table-fixed">
                <colgroup>
                  <col className="w-[44%]" />
                  <col className="w-[10%]" />
                  <col className="w-[12%]" />
                  <col className="w-[20%]" />
                  <col className="w-[14%]" />
                </colgroup>
                <thead>
                  <tr className="border-b border-[var(--border)]">
                    <Th className="text-left">Coin</Th>
                    <Th className="text-right">Fee</Th>
                    <Th className="text-right">Sold</Th>
                    <Th className="text-right">Pending</Th>
                    <Th className="text-right">Created</Th>
                  </tr>
                </thead>
                <tbody>
                  {mine
                    .slice()
                    .sort((a, b) => b.createdAt - a.createdAt)
                    .map((c) => {
                      const mode = modes[c.address]?.mode;
                      const paysCreator = mode === 0;
                      return (
                        <tr
                          key={c.address}
                          className="border-b border-[var(--border)] hover:bg-[var(--card-hover)] transition-colors"
                        >
                          <td className="py-3 px-3 overflow-hidden">
                            <Link
                              href={`/token?address=${c.address}`}
                              className="flex items-center gap-3"
                            >
                              <CoinIcon iconUri={c.iconUri} symbol={c.symbol} size={36} />
                              <span className="min-w-0">
                                <span className="flex items-center gap-2">
                                  <span className="truncate font-display font-semibold text-sm text-[var(--text)]">
                                    {c.name}
                                  </span>
                                  {testCoinNote(c.address) && (
                                    <span className="shrink-0 rounded border border-[var(--border)] px-1 py-0.5 text-[10px] font-normal text-[var(--text)]/60">
                                      test
                                    </span>
                                  )}
                                </span>
                                <span className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-xs text-[var(--text-muted)]">
                                  <span className="w-[54px] shrink-0">${c.symbol}</span>
                                  {mode !== undefined && (
                                    <span className="fee-tag whitespace-nowrap rounded border px-1 py-0.5 text-[10px] font-medium">
                                      {feeMode(mode).label}
                                    </span>
                                  )}
                                </span>
                              </span>
                            </Link>
                          </td>
                          <td className="py-3 px-3 text-right font-mono text-sm tabular-nums text-[var(--text)]">
                            {pctOfBps(c.feeBps)}%
                          </td>
                          <td className="py-3 px-3 text-right font-mono text-sm tabular-nums text-[var(--text)]">
                            {c.migrated ? "graduated" : `${c.bondingProgress.toFixed(1)}%`}
                          </td>
                          <td className="py-3 px-3 text-right font-mono text-sm tabular-nums">
                            {paysCreator ? (
                              <span className="whitespace-nowrap text-[var(--text)]">
                                {formatAmount(c.creatorFees ?? 0, 4)} {c.quoteSymbol}
                              </span>
                            ) : (
                              <span className="text-[var(--text-dim)]">-</span>
                            )}
                          </td>
                          <td className="py-3 px-3 text-right font-mono text-xs whitespace-nowrap text-[var(--text-dim)]">
                            {c.createdAt ? timeAgo(c.createdAt) : "-"}
                          </td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </div>
          )}

          <h2 className="mt-10 mb-3 font-display text-lg font-semibold text-[var(--text)]">
            Holdings
          </h2>
          {balances === null ? (
            <div className="panel p-6 text-center text-sm text-[var(--text-muted)]">
              Reading balances…
            </div>
          ) : holdings.length === 0 ? (
            <div className="panel p-6 text-center text-sm text-[var(--text-muted)]">
              Nothing held in this wallet.
            </div>
          ) : (
            <div className="panel divide-y divide-[var(--border)]">
              {holdings.map((h) => (
                <div key={h.key} className="flex items-center gap-3 px-4 py-3">
                  {h.iconUri !== undefined ? (
                    <CoinIcon iconUri={h.iconUri} symbol={h.symbol} size={32} />
                  ) : (
                    <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full border border-[var(--border)] font-mono text-[10px] text-[var(--text-muted)]">
                      {h.symbol.slice(0, 3)}
                    </span>
                  )}
                  <span className="min-w-0">
                    <span className="block truncate font-display text-sm font-semibold text-[var(--text)]">
                      {h.name}
                    </span>
                    <span className="block font-mono text-xs text-[var(--text-muted)]">
                      {h.key === "apt" ? "APT" : `$${h.symbol}`}
                    </span>
                  </span>
                  <span className="ml-auto text-right">
                    <span className="block whitespace-nowrap font-mono text-sm tabular-nums text-[var(--text)]">
                      {formatNumber(h.amount)} {h.symbol}
                    </span>
                    <span className="block font-mono text-xs tabular-nums text-[var(--text-dim)]">
                      {formatUsd(h.usd)}
                    </span>
                  </span>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </main>
  );
}

function StatCard({
  label,
  value,
  title,
}: {
  label: string;
  value: string;
  title?: string;
}) {
  return (
    <div className="panel-warm p-4 rounded-lg" title={title}>
      <div className="text-xs text-[var(--text)]/60 mb-1">{label}</div>
      <div className="data-mono text-lg font-semibold whitespace-nowrap text-[var(--text)]">
        {value}
      </div>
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

function Fallback() {
  return (
    <main className="max-w-6xl mx-auto px-6 py-12">
      <div className="panel p-10 text-center text-sm text-[var(--text-muted)]">
        Loading wallet…
      </div>
    </main>
  );
}
