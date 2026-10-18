"use client";

import { useState, useEffect, useCallback, useMemo } from "react";
import Link from "next/link";
import { useWallet } from "@aptos-labs/wallet-adapter-react";
import { WalletButton } from "@/lib/aptos";
import { CoinIcon } from "@/components/CoinIcon";
import {
  fetchAllCoinsFast,
  formatAddress,
  formatNumber,
  formatUsd,
  marketCapUsd,
  type CoinListItem,
} from "@/lib/data";
import { feeMode, formatBps, NETWORK_NAME } from "@/lib/config";
import { useLaunchpad } from "@/lib/launchpad";
import { APT_USD_FALLBACK, fetchAptPriceUsd } from "@/lib/price";
import Identity from "@/components/Identity";
import { useProfile } from "@/lib/profile";

/** The coin's fee destination, and whether the batch read proves it. */
interface Receiver {
  /** 0 creator, 1 holders/stakers, 2 buyback & burn. */
  mode: number;
  /** The `feeMode` label for {@link mode}. */
  label: string;
  /** False when no fee has accrued yet, so the mode is not yet observable. */
  proven: boolean;
}

/**
 * Where a coin's fee share goes, from the aggregate row the board already loads.
 *
 * The deployed `launchpad` module stores the mode inside each coin and exposes
 * it only through the per-coin `fee_destination` view — a read this page must
 * not make, or it leaves the node's shared rate budget. The mode is still
 * recoverable from the batch curve row, because the contract's `book_fee`
 * credits exactly one destination per mode and leaves the others at zero:
 *
 *   - a positive `creator_fees` can only mean Creator — no other mode ever
 *     books the fee there;
 *   - a positive `diverted_to_platform` (the holder share arriving with nobody
 *     staked) or a positive `total_staked` means Holders;
 *   - a coin that has traded yet shows neither can only be Buyback.
 *
 * A coin that has never traded has booked no fee anywhere, so nothing on chain
 * distinguishes its mode yet; it falls back to the contract's documented
 * default, Creator.
 */
function receiverOf(c: CoinListItem): Receiver {
  // Forward-compatible: use the mode directly if the data layer ever carries it.
  const raw = (c as CoinListItem & { feeMode?: number }).feeMode;
  if (typeof raw === "number") {
    return { mode: raw, label: feeMode(raw).label, proven: true };
  }
  if ((c.creatorFees ?? 0) > 0) {
    return { mode: 0, label: feeMode(0).label, proven: true };
  }
  if (c.divertedToPlatform > 0 || c.totalStaked > 0) {
    return { mode: 1, label: feeMode(1).label, proven: true };
  }
  if (c.tradeCount > 0) {
    return { mode: 2, label: feeMode(2).label, proven: true };
  }
  return { mode: 0, label: feeMode(0).label, proven: false };
}

/** Per-quote sum of claimable creator fees, e.g. "0.062853 APT" — never mixed. */
function claimableSummary(rows: CoinListItem[]): string {
  const byQuote = new Map<string, number>();
  for (const c of rows) {
    const amt = c.creatorFees ?? 0;
    if (amt > 0) byQuote.set(c.quoteSymbol, (byQuote.get(c.quoteSymbol) ?? 0) + amt);
  }
  if (!byQuote.size) return "None yet";
  return [...byQuote.entries()]
    .map(([symbol, total]) => `${formatNumber(total)} ${symbol}`)
    .join(", ");
}

type ClaimStatus = "pending" | "confirmed" | "failed";

export default function Dashboard() {
  const { connected, account } = useWallet();
  const address = account?.address?.toString() ?? "";
  /** This wallet's own profile, so the header shows a name once it has one. */
  const me = useProfile(address);

  /** Every coin on chain, from the same two aggregate reads the board makes. */
  const [coins, setCoins] = useState<CoinListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /** APT/USD, for converting APT-quoted market caps to dollars. */
  const [aptUsd, setAptUsd] = useState(APT_USD_FALLBACK);
  /** Per-coin claim state, keyed by token address. */
  const [claims, setClaims] = useState<Record<string, { status: ClaimStatus; message?: string }>>({});

  const { claimCreatorFees, isLoading: txLoading } = useLaunchpad();

  /**
   * One `fetchAllCoinsFast()` — exactly the board's two view calls
   * (`coins_page` + `curves_page`) — at the board's 60 s cadence. Nothing here
   * adds a per-coin read.
   */
  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setCoins(await fetchAllCoinsFast());
    } catch (e) {
      console.error("dashboard aggregate read failed:", e);
      setError(`Couldn't reach ${NETWORK_NAME}. Retrying…`);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!connected) return;
    load();
    const id = setInterval(load, 60_000);
    return () => clearInterval(id);
  }, [connected, load]);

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

  /** The coins this wallet created — the only rows this page is about. */
  const mine = useMemo(
    () => coins.filter((c) => c.creator.toLowerCase() === address.toLowerCase()),
    [coins, address]
  );

  const yourMcap = mine.reduce(
    (s, c) => s + marketCapUsd(c.quote, c.marketCap, aptUsd),
    0
  );

  const doClaim = useCallback(
    async (c: CoinListItem) => {
      setClaims((s) => ({ ...s, [c.address]: { status: "pending" } }));
      try {
        await claimCreatorFees(c.address);
        setClaims((s) => ({ ...s, [c.address]: { status: "confirmed" } }));
        // Re-read the aggregate so the row's balance and market cap are current.
        await load();
      } catch (e) {
        setClaims((s) => ({
          ...s,
          [c.address]: {
            status: "failed",
            message: e instanceof Error ? e.message : "Claim failed",
          },
        }));
      }
    },
    [claimCreatorFees, load]
  );

  if (!connected) {
    return (
      <main className="max-w-4xl mx-auto px-6 py-16 text-center">
        <div className="text-4xl mb-4">◈</div>
        <h1 className="font-display text-2xl font-bold text-[var(--text)] mb-3">
          Rewards
        </h1>
        <p className="text-[var(--text-muted)] mb-6 text-sm max-w-md mx-auto">
          Connect your wallet to see the coins you created, their market cap and
          bonding-curve progress, where each coin&apos;s trade fee goes, and to claim
          creator fees.
        </p>
        <div className="flex justify-center">
          <WalletButton />
        </div>
      </main>
    );
  }

  return (
    <main className="max-w-5xl mx-auto px-6 py-10">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="font-display text-2xl font-bold text-[var(--text)] mb-1">
            Rewards
          </h1>
          <div className="mt-2">
            <Identity address={address} profile={me} size={28} showAddress />
          </div>
        </div>
        <button
          onClick={load}
          disabled={loading}
          className="btn btn-secondary text-sm py-1.5"
        >
          Refresh
        </button>
      </div>

      {/* Stats — the creator's own aggregates, straight off the batch read. */}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-4 mb-6">
        <StatCard label="Coins created" value={formatNumber(mine.length)} />
        <StatCard label="Your market cap" value={formatUsd(yourMcap)} />
        <StatCard label="Claimable fees" value={claimableSummary(mine)} accent="var(--buy)" />
      </div>

      <div className="panel p-5">
        <div className="flex items-baseline justify-between mb-4">
          <h2 className="font-display text-lg font-bold text-[var(--text)]">
            Your coins
          </h2>
          <span className="font-mono text-xs text-[var(--text-dim)]">
            {mine.length} {mine.length === 1 ? "coin" : "coins"}
          </span>
        </div>

        {loading && !coins.length ? (
          <p className="text-center py-16 text-sm text-[var(--text-muted)]">
            Reading from {NETWORK_NAME}…
          </p>
        ) : error && !coins.length ? (
          <div className="text-center py-16">
            <p className="text-sm text-[var(--sell)] mb-3">{error}</p>
            <button onClick={load} className="btn btn-secondary">
              Retry
            </button>
          </div>
        ) : mine.length === 0 ? (
          <div className="text-center py-16">
            <div className="text-4xl mb-3">◈</div>
            <p className="font-display text-lg text-[var(--text)] mb-1">
              You have not created any coins yet
            </p>
            <p className="text-sm text-[var(--text-muted)] mb-5">
              Create a coin to start earning its trade fee.
            </p>
            <Link href="/create" className="btn btn-primary inline-block">
              Create a coin
            </Link>
          </div>
        ) : (
          <div className="space-y-3">
            {mine.map((c) => (
              <CoinRow
                key={c.address}
                coin={c}
                aptUsd={aptUsd}
                isCreator
                claim={claims[c.address]}
                busy={txLoading}
                onClaim={() => doClaim(c)}
              />
            ))}
          </div>
        )}
      </div>

      {/* Claim history lives in on-chain events only the hosted indexer can
          list, and it rate-limits anonymous callers. Stated, not faked. */}
      <div className="panel p-5 mt-5">
        <h2 className="font-display text-lg font-bold text-[var(--text)] mb-2">
          Claim history
        </h2>
        <p className="text-sm text-[var(--text-muted)] leading-relaxed">
          Not available yet. Creator-fee claims are on-chain events, and the
          hosted Aptos indexer is the only source that can list them — it
          rate-limits anonymous callers, so this page loads no history rather
          than showing a guessed one.
        </p>
      </div>
    </main>
  );
}

function CoinRow({
  coin: c,
  aptUsd,
  isCreator,
  claim,
  busy,
  onClaim,
}: {
  coin: CoinListItem;
  aptUsd: number;
  isCreator: boolean;
  claim?: { status: ClaimStatus; message?: string };
  busy: boolean;
  onClaim: () => void;
}) {
  const receiver = receiverOf(c);
  const balance = c.creatorFees ?? 0;
  // Claiming is only ever valid for the creator, in Creator mode, with a
  // balance — the same three conditions the coin page and the contract use.
  const canClaim = isCreator && receiver.mode === 0 && balance > 0;

  const pending = claim?.status === "pending";
  const confirmed = claim?.status === "confirmed";
  const failed = claim?.status === "failed";

  return (
    <div className="border border-[var(--border)] rounded-[var(--radius)] p-4">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <Link
          href={`/token?address=${c.address}`}
          className="flex items-center gap-3 min-w-0 group"
        >
          <CoinIcon iconUri={c.iconUri} symbol={c.symbol} size={40} />
          <div className="min-w-0">
            <div className="font-display font-semibold text-sm text-[var(--text)] truncate">
              {c.name}
            </div>
            <div className="font-mono text-xs text-[var(--text-muted)]">
              ${c.symbol} / {c.quoteSymbol}
            </div>
          </div>
        </Link>
        <div className="text-right">
          <div className="font-mono text-sm text-[var(--text)]">
            {formatUsd(marketCapUsd(c.quote, c.marketCap, aptUsd))}
          </div>
          <div className="text-xs text-[var(--text-muted)]">market cap</div>
        </div>
      </div>

      {/* Bonding-curve progress — same bar the Explore board draws. */}
      <div className="mt-3 flex items-center gap-2">
        <div className="flex-1 h-2 bg-[var(--border)] rounded-full overflow-hidden">
          <div
            className={`h-full rounded-full ${
              "bg-[var(--aptos)]"
            }`}
            style={{ width: `${c.bondingProgress}%` }}
          />
        </div>
        <span className="font-mono text-xs text-[var(--text-dim)] w-12 text-right">
          {c.migrated ? "100%" : `${c.bondingProgress.toFixed(1)}%`}
        </span>
      </div>

      {/* Coin-side fee, where it goes, and the one action available. */}
      <div className="mt-3 pt-3 border-t border-[var(--border)]/60 flex items-end justify-between gap-3 flex-wrap">
        <div>
          <div className="text-xs text-[var(--text-muted)]">
            Coin fee ({formatBps(c.feeBps)}) goes to{" "}
            <span
              className="text-[var(--text)]"
              title={
                receiver.proven
                  ? "Read from this coin's on-chain fee routing."
                  : "No fee has accrued yet, so the mode is not yet observable; Creator is the contract default."
              }
            >
              {receiver.label}
            </span>
          </div>
          <div className="font-mono text-sm text-[var(--text)] mt-0.5">
            {balance.toFixed(6)} {c.quoteSymbol}
            {canClaim && (
              <span className="text-[var(--text-muted)]"> claimable by you</span>
            )}
          </div>
        </div>

        <div className="text-right">
          {canClaim && !confirmed && (
            <button
              onClick={onClaim}
              disabled={pending || busy}
              className="btn btn-primary text-xs py-1.5 disabled:opacity-40"
            >
              {failed ? "Retry claim" : pending ? "Claiming…" : "Claim"}
            </button>
          )}
          {confirmed && (
            <span className="font-mono text-xs text-[var(--buy)]">Claimed ✓</span>
          )}
          {!canClaim && !confirmed && (
            <span className="font-mono text-xs text-[var(--text-dim)]">
              {receiver.mode === 0 ? "Nothing to claim" : "No creator fee"}
            </span>
          )}
        </div>
      </div>

      {failed && claim?.message && (
        <p className="mt-2 text-xs break-words text-[var(--sell)]">{claim.message}</p>
      )}
    </div>
  );
}

function StatCard({
  label,
  value,
  accent,
}: {
  label: string;
  value: string;
  accent?: string;
}) {
  return (
    <div className="stat-card p-4">
      <div className="font-mono text-xl font-bold" style={{ color: accent ?? "var(--text)" }}>
        {value}
      </div>
      <div className="text-xs text-[var(--text-muted)] mt-1">{label}</div>
    </div>
  );
}
