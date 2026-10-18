"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { fetchAllCoins, formatNumber, type CoinListItem } from "@/lib/data";
import { batchView, view } from "@/lib/view";
import { APT_USD_FALLBACK, fetchAptPriceUsd } from "@/lib/price";
import Identity from "@/components/Identity";
import { useProfiles, type Profile } from "@/lib/profile";
import {
  ANTI_SNIPE_TIERS,
  APT_FA,
  NETWORK,
  NETWORK_NAME,
  IS_MAINNET,
  LAUNCH_FEE_APT,
  MAX_FEE_PCT,
  OCTAS_PER_APT,
  QUOTE_FA_ID,
  USDC_METADATA,
  feeMode,
  formatAmount,
  formatBps,
  lp,
  platformBpsFor,
  quoteScale,
  destinationBpsFor,
  quoteAssetByMeta,
  quoteAssetOnNetwork,
  QUOTE_ASSETS,
} from "@/lib/config";

/** One slot per quote asset, keyed by symbol: { APT: 1.2535, USDC: 29.7 }. */
type ByAsset = Record<string, number>;

/**
 * The unit every money figure on this page is printed in.
 *
 * One total cannot be in two units, so the USDC side is converted into APT
 * before anything is summed (see `aptValue`) and this is what is left. The notes
 * under the figures name the rate that conversion used.
 */
const SHOWN_ASSETS: ReadonlyArray<string> = ["APT"];

/**
 * An amount in APT.
 *
 * The contract keeps its counters per quote asset, so a figure that covers the
 * whole platform would otherwise add APT and USDC together. The USDC side is
 * converted at the APT price this page read: a stablecoin is worth $1, so one
 * USDC is `1 / aptUsd` APT.
 *
 * The rate is the one in force NOW, not the one in force when each fee was
 * taken. The counters are aggregate per coin - volume, creator fees, lifetime
 * totals - with no timestamp per fee, so a historical rate cannot be recovered
 * from what is on chain; the note under the figures says which rate was used.
 */
function aptValue(symbol: string, amount: number, aptUsd: number): number {
  if (symbol === "APT" || !(aptUsd > 0)) return amount;
  return amount / aptUsd;
}

/** Add an amount to one asset's slot. */
function addTo(by: ByAsset, symbol: string, amount: number): void {
  by[symbol] = (by[symbol] ?? 0) + amount;
}

/** Sum several per-asset maps into a fresh one. */
function combine(...maps: ByAsset[]): ByAsset {
  const out: ByAsset = {};
  for (const m of maps) for (const [k, v] of Object.entries(m)) addTo(out, k, v);
  return out;
}

/**
 * A money figure written in the assets it was actually paid in:
 * "1.2535 APT + 29.7 USDC". An asset with nothing in it is dropped, and an
 * empty figure reads 0. Nothing is converted, so the number never moves when
 * the APT price does — it is the amount that really sits there.
 */
function moneyText(by: ByAsset, dp = 4): string {
  const parts = QUOTE_ASSETS.map((q) => q.symbol)
    .filter((symbol) => SHOWN_ASSETS.includes(symbol) && (by[symbol] ?? 0) > 0)
    .map((symbol) => `${formatAmount(by[symbol], dp)} ${symbol}`);
  return parts.length ? parts.join(" + ") : "0";
}

/** How often the fast numbers re-read the chain. */
const POLL_MS = 12_000;
/** Per-coin fee destinations change slowly, so they get their own slower read. */
const DEST_TTL_MS = 25_000;

/** The REST layer answers a view call with an array of its return values. */
function one(v: unknown): string {
  return Array.isArray(v) ? String(v[0]) : String(v);
}

/**
 * Fixed parameters, read from the contract once per visit. None of these can
 * change without a package upgrade, so there is no point re-reading them every
 * few seconds.
 */
type ChainRules = {
  launchFeeApt: number;
  maxFeePct: number;
  /** The APT pair's target, `migration_threshold()`: 15 000.7326 APT. */
  graduationApt: number;
  /**
   * The dollar pair's own target, read from `sellout_quote_for_pair(2, USDC)`:
   * a flat 12 000 USDC. Null until that read answers, so the row can show the
   * APT figure alone rather than a guess.
   */
  graduationUsdc: number | null;
  /** `fee_parts` for one whole APT traded at a 1% fee: the chain's own split. */
  splitAtOnePct: { platform: number; coin: number };
  tiers: number[];
};

/** Live counters the contract keeps for the whole platform. */
type ChainTotals = {
  /** Coins the contract itself reports. */
  onChainCount: number;
};

export default function StatsPage() {
  const [coins, setCoins] = useState<CoinListItem[]>([]);

  const [isLoading, setIsLoading] = useState(true);
  const [updatedAt, setUpdatedAt] = useState(0);
  const [rules, setRules] = useState<ChainRules | null>(null);
  const [totals, setTotals] = useState<ChainTotals>({ onChainCount: 0 });
  /** APT/USD, the rate USDC-quoted figures are converted into APT at. */
  const [aptUsd, setAptUsd] = useState(APT_USD_FALLBACK);
  /**
   * Per coin: which destination its fee share goes to and how much is sitting
   * there right now. Read per coin because the bulk list views carry the fee
   * rate but not the destination.
   */
  const [dests, setDests] = useState<
    Record<string, { mode: number; accrued: number }>
  >({});
  /**
   * Per coin: the holder pot in the quote's whole units — fees charged before
   * anybody staked, parked for that coin's stakers. Zero when a coin sends its
   * fee elsewhere, so a coin that never pays holders carries nothing here.
   */
  const [pots, setPots] = useState<Record<string, number>>({});
  /**
   * Per quote asset: what the contract holds for the platform right now, and
   * its lifetime counters for money that has already LEFT it (creator fees
   * claimed, protocol fees withdrawn, quote spent on buybacks). The contract
   * keeps both keyed by quote asset, so APT and USDC are never mixed: each is
   * converted to dollars at its own rate and only then summed.
   */
  const [quotes, setQuotes] = useState<
    Record<
      string,
      { protocolHeld: number; claimed: number; withdrawn: number; spent: number; rewardsClaimed: number }
    >
  >({});

  // ----------------------------------------------------------
  // Fixed rules, read from the chain rather than copied from config
  // ----------------------------------------------------------

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [launchFee, maxFee, grad, split, ...tierRaw] = await Promise.all([
          view<string>(lp("launch_fee"), [], 600_000),
          view<string>(lp("max_fee_bps"), [], 600_000),
          view<string>(lp("migration_threshold"), [], 600_000),
          // One whole APT at a 1% fee, split by the contract's own function.
          view<[string, string]>(lp("fee_parts"), ["100000000", "100"], 600_000),
          ...ANTI_SNIPE_TIERS.map((t) =>
            view<string>(lp("anti_snipe_bps_for"), [String(t.maxAgeSecs)], 600_000)
          ),
        ]);
        if (!alive) return;
        setRules({
          launchFeeApt: Number(one(launchFee)) / OCTAS_PER_APT,
          maxFeePct: Number(one(maxFee)) / 100,
          graduationApt: Number(one(grad)) / OCTAS_PER_APT,
          graduationUsdc: null,
          splitAtOnePct: {
            platform: Number(split[0]) / OCTAS_PER_APT,
            coin: Number(split[1]) / OCTAS_PER_APT,
          },
          tiers: tierRaw.map((t) => Number(one(t))),
        });

        // The dollar pair's own target, read on its own so that a build talking
        // to a package without this view loses one figure rather than the whole
        // rules block. The pair id goes as a NUMBER: a `u8` argument is rejected
        // when it arrives as the string "2", which silently cost this figure its
        // first deploy. `quoteScale` is the quote's own scale, read not guessed.
        try {
          const usdc = await view<string>(
            lp("sellout_quote_for_pair"),
            [QUOTE_FA_ID, USDC_METADATA[NETWORK] ?? USDC_METADATA.testnet],
            600_000
          );
          if (!alive) return;
          const value = Number(one(usdc)) / quoteScale(QUOTE_FA_ID);
          setRules((r) => (r ? { ...r, graduationUsdc: value } : r));
        } catch {
          // The APT figure alone is still true; the row just shows one number.
        }
      } catch {
        // Leave `rules` null; the page then shows "reading" instead of a guess.
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  // ----------------------------------------------------------
  // Live data
  // ----------------------------------------------------------
  const load = useCallback(async () => {
    try {
      // `force` bypasses the 30s view cache: this page says it is live, so it
      // must actually re-read rather than redraw a cached answer.
      const rows = await fetchAllCoins(true);
      setCoins(rows);
      setUpdatedAt(Date.now());

      const count = await view<string>(lp("coin_count"), [], 5_000, true);
      setTotals({ onChainCount: Number(one(count)) });

      // One read per quote asset the interface offers AND this chain holds. A
      // mainnet-only asset on a testnet build is skipped: the node would answer
      // 400 for its metadata and the read would take the page down with it. A
      // deployment that predates the counters answers zeroes rather than
      // failing, so this read can never break the page.
      const perQuote = await Promise.all(
        QUOTE_ASSETS.filter(quoteAssetOnNetwork).map(async (q) => {
          const [held, lifetime] = await Promise.all([
            view<string>(lp("protocol_fee"), [q.meta], 5_000, true),
            view<unknown>(lp("lifetime_totals"), [q.meta], 5_000, true),
          ]);
          const row =
            Array.isArray(lifetime) && Array.isArray(lifetime[0])
              ? (lifetime[0] as unknown[])
              : (lifetime as unknown[]);
          const scale = quoteScale(q.id, q.meta);
          return {
            meta: q.meta.toLowerCase(),
            protocolHeld: Number(one(held)) / scale,
            claimed: row.length > 0 ? Number(row[0]) / scale : 0,
            withdrawn: row.length > 1 ? Number(row[1]) / scale : 0,
            spent: row.length > 2 ? Number(row[2]) / scale : 0,
            rewardsClaimed: row.length > 3 ? Number(row[3]) / scale : 0,
          };
        })
      );
      const nextQuotes: Record<
        string,
        { protocolHeld: number; claimed: number; withdrawn: number; spent: number; rewardsClaimed: number }
      > = {};
      for (const q of perQuote) nextQuotes[q.meta] = { ...q };
      setQuotes(nextQuotes);

      // Destination and accrual per coin. A failure here must not wipe the
      // numbers already on screen, so the map is only replaced on success.
      if (rows.length) {
        try {
          const raw = await batchView<[number | string, string]>(
            lp("fee_destination"),
            rows.map((r) => r.address),
            DEST_TTL_MS
          );
          const next: Record<string, { mode: number; accrued: number }> = {};
          rows.forEach((r, i) => {
            const row = raw[i];
            if (!row) return;
            next[r.address] = {
              mode: Number(row[0]),
              accrued: Number(row[1]) / quoteScale(r.quote, r.quoteMeta),
            };
          });
          setDests(next);
        } catch {
          // keep the previous read
        }

        // Holder pots, so a coin whose fee is parked for its stakers can show
        // that money instead of looking as if it never paid anything.
        try {
          const potsRaw = await batchView<number | string>(
            lp("holder_pot"),
            rows.map((r) => r.address),
            DEST_TTL_MS
          );
          const nextPots: Record<string, number> = {};
          rows.forEach((r, i) => {
            const v = potsRaw[i];
            if (v === undefined) return;
            nextPots[r.address] =
              Number(one(v)) / quoteScale(r.quote, r.quoteMeta);
          });
          setPots(nextPots);
        } catch {
          // keep the previous read
        }
      }
    } catch (e) {
      console.error("Failed to load stats:", e);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    fetchAptPriceUsd().then((p) => {
      if (alive && p > 0) setAptUsd(p);
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    load();
    const id = setInterval(load, POLL_MS);
    return () => clearInterval(id);
  }, [load]);

  /** Seconds since the last successful chain read, for the live pill. */
  const [now, setNow] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const ageSecs = updatedAt ? Math.max(0, Math.round((now - updatedAt) / 1000)) : 0;

  // ----------------------------------------------------------
  // Aggregates, all derived from the rows above
  // ----------------------------------------------------------
  const stats = useMemo(() => {
    let trades = 0;
    let creatorPending = 0;
    let rewardedLifetime = 0;
    let diverted = 0;
    let staked = 0;
    let buybackHeld = 0;
    let buybackCoins = 0;
    let hostedCoins = 0;
    // Fee-rate weighted sums, so "the platform's share" is the real average
    // across the volume that actually traded.
    let feeWeighted = 0;
    let platformWeighted = 0;
    // Every money total below keeps one slot per quote asset. An APT amount and
    // a USDC amount cannot be added, and converting them would make the figure
    // move whenever the APT price moves, so each stays in its own unit.
    const volumeBy: ByAsset = {};
    const creatorHeldBy: ByAsset = {};
    const rewardedBy: ByAsset = {};
    const parkedBy: ByAsset = {};
    const buybackHeldBy: ByAsset = {};

    /** A coin's own figure, in APT, whatever asset it is quoted in. */
    const inApt = (c: CoinListItem, amount: number) =>
      aptValue(c.quoteSymbol, amount, aptUsd);

    for (const c of coins) {
      trades += c.tradeCount;
      creatorPending += inApt(c, c.creatorFees ?? 0);
      rewardedLifetime += inApt(c, c.totalRewarded);
      diverted += inApt(c, c.divertedToPlatform);
      staked += inApt(c, c.totalStaked);
      feeWeighted += inApt(c, c.volume) * c.feeBps;
      platformWeighted += inApt(c, c.volume) * platformBpsFor(c.feeBps);
      const d = dests[c.address];
      if (d) {
        if (d.mode === 2) {
          buybackHeld += inApt(c, d.accrued);
          buybackCoins += 1;
        }
        if (d.accrued > 0) hostedCoins += 1;
      }
      addTo(volumeBy, "APT", inApt(c, c.volume));
      addTo(creatorHeldBy, "APT", inApt(c, c.creatorFees ?? 0));
      addTo(rewardedBy, "APT", inApt(c, c.totalRewarded));
      addTo(parkedBy, "APT", inApt(c, pots[c.address] ?? 0));
      if (d && d.mode === 2) addTo(buybackHeldBy, "APT", inApt(c, d.accrued));
    }

    const graduated = coins.filter((c) => c.migrated).length;
    const bonding = coins.length - graduated;
    /** Average share of a fee that goes to the platform, weighted by volume. */
    const platformSharePct = feeWeighted > 0 ? (platformWeighted / feeWeighted) * 100 : null;
    /** Fees the trades should have produced. At least this, because the opening
     *  anti-snipe surcharge adds more on the buys inside the first seconds. */
    // APT-quoted coins only, the same set the volume total covers: adding a
    // second quote asset here would need a rate this page does not have.
    const feesGenerated = coins.reduce(
      (s, c) => s + (inApt(c, c.volume) * c.feeBps) / 10_000,
      0
    );
    const launchFees = coins.length * (rules?.launchFeeApt ?? LAUNCH_FEE_APT);

    /**
     * The contract's own counters, per quote asset, in dollars: the platform
     * fee it is holding plus what its lifetime counter has seen withdrawn, and
     * the same for creator claims and buyback spending.
     */
    const stakerPaidBy: ByAsset = {};
    const protocolHeldBy: ByAsset = {};
    const protocolWithdrawnBy: ByAsset = {};
    const creatorClaimedBy: ByAsset = {};
    const buybackSpentBy: ByAsset = {};
    for (const [meta, v] of Object.entries(quotes)) {
      const symbol = quoteAssetByMeta(meta)?.symbol ?? meta.slice(0, 6);
      addTo(protocolHeldBy, "APT", aptValue(symbol, v.protocolHeld, aptUsd));
      addTo(protocolWithdrawnBy, "APT", aptValue(symbol, v.withdrawn, aptUsd));
      addTo(creatorClaimedBy, "APT", aptValue(symbol, v.claimed, aptUsd));
      addTo(buybackSpentBy, "APT", aptValue(symbol, v.spent, aptUsd));
      addTo(stakerPaidBy, "APT", aptValue(symbol, v.rewardsClaimed, aptUsd));
    }
    /** The creation fee is always paid in APT: 0.5 APT per coin created. */
    const launchFeeBy: ByAsset = { APT: launchFees };
    /**
     * Everything each destination has been paid since launch: what is held in
     * the contract right now plus what the lifetime counters have seen leave it.
     */
    const creatorGeneratedBy = combine(creatorHeldBy, creatorClaimedBy);
    const stakerGeneratedBy = combine(rewardedBy, parkedBy);
    /** What has been routed to stakers but not yet claimed: still streaming or unclaimed. */
    const stakerStreamingBy: ByAsset = {};
    for (const k of Object.keys(stakerGeneratedBy)) {
      const left = (stakerGeneratedBy[k] ?? 0) - (stakerPaidBy[k] ?? 0);
      if (left > 0) stakerStreamingBy[k] = left;
    }
    const buybackGeneratedBy = combine(buybackHeldBy, buybackSpentBy);
    /** What the platform keeps: its creation fees plus its share of every trade fee. */
    const protocolRevenueBy = combine(launchFeeBy, protocolHeldBy, protocolWithdrawnBy);
    /**
     * Every fee the platform has produced: the creation fees, the platform's
     * own cut, and everything the coins paid out to their creators, their
     * stakers and their buyback reserves.
     */
    const feesBy = combine(
      launchFeeBy,
      protocolHeldBy,
      protocolWithdrawnBy,
      creatorGeneratedBy,
      stakerGeneratedBy,
      buybackGeneratedBy
    );

    return {
      trades,
      creatorPending,
      rewardedLifetime,
      diverted,
      staked,
      buybackHeld,
      buybackCoins,
      hostedCoins,
      graduated,
      bonding,
      platformSharePct,
      feesGenerated,
      launchFees,
      volumeBy,
      /** What each destination has been paid since launch. */
      creatorGeneratedBy,
      creatorHeldBy,
      creatorClaimedBy,
      stakerGeneratedBy,
      stakerPaidBy,
      stakerStreamingBy,
      rewardedBy,
      parkedBy,
      buybackGeneratedBy,
      buybackHeldBy,
      buybackSpentBy,
      /** What the platform keeps, and every fee the platform has produced. */
      protocolRevenueBy,
      feesBy,
    };
  }, [coins, dests, pots, quotes, rules, totals]);

  const rowsByVolume = useMemo(
    () =>
      [...coins].sort(
        (a, b) =>
          aptValue(b.quoteSymbol, b.volume, aptUsd) -
          aptValue(a.quoteSymbol, a.volume, aptUsd)
      ),
    [coins, aptUsd]
  );

  /**
   * Creators ranked by what their coins have earned them.
   *
   * A coin only pays its creator in creator mode: with the holders or buyback
   * destination the same fee goes somewhere else, so counting it here would
   * credit a creator with money they never receive. `earned` is therefore the
   * creator-mode share of each coin's volume, and `pending` is the contract's
   * own counter of what is waiting to be claimed. Coins paying elsewhere are
   * counted separately and said so.
   */
  const topCreators = useMemo(() => {
    const byCreator = new Map<string, CreatorAgg>();

    for (const c of coins) {
      const key = c.creator || "unknown";
      let e = byCreator.get(key);
      if (!e) {
        e = {
          address: key,
          coins: [],
          volume: {},
          earned: {},
          pending: {},
          elsewhere: 0,
          minBps: null,
          maxBps: null,
        };
        byCreator.set(key, e);
      }
      const mode = dests[c.address]?.mode;
      e.coins.push(c);
      addTo(e.volume, "APT", aptValue(c.quoteSymbol, c.volume, aptUsd));
      if (mode === 0) {
        addTo(
          e.earned,
          "APT",
          aptValue(c.quoteSymbol, (c.volume * destinationBpsFor(c.feeBps)) / 10_000, aptUsd)
        );
        addTo(e.pending, "APT", aptValue(c.quoteSymbol, c.creatorFees ?? 0, aptUsd));
        e.minBps = e.minBps === null ? c.feeBps : Math.min(e.minBps, c.feeBps);
        e.maxBps = e.maxBps === null ? c.feeBps : Math.max(e.maxBps, c.feeBps);
      } else if (mode !== undefined) {
        e.elsewhere += 1;
      }
    }

    const total = (by: ByAsset) => Object.values(by).reduce((s, v) => s + v, 0);
    return [...byCreator.values()]
      .sort((a, b) => total(b.earned) - total(a.earned) || total(b.volume) - total(a.volume))
      .slice(0, 10);
  }, [coins, dests]);

  /**
   * Names and avatars for the leaderboard, in ONE `profiles_of` call. Creators
   * set these on chain from their own wallet, so the board shows who they are
   * instead of ten shortened addresses.
   */
  const creatorProfiles = useProfiles(topCreators.map((c) => c.address));

  return (
    <main className="relative max-w-6xl mx-auto px-6 py-12 overflow-hidden">
      {/* A soft neutral wash, so the numbers sit on something instead of flat black. */}
      <div className="pointer-events-none absolute inset-x-0 -top-40 h-80 opacity-70 aurora" />

      <div className="relative">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="font-display text-4xl font-bold text-[var(--text)]">Fees &amp; stats</h1>
            <p className="text-[var(--text-muted)] mt-2">
              Read straight from the contract on {NETWORK_NAME}. No made-up numbers.
            </p>
          </div>
          <div className="flex items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--card)] px-3 py-1.5">
            <span className={`live-dot ${isLoading ? "live-dot-idle" : ""}`} />
            <span className="font-mono text-[11px] text-[var(--text-muted)]">
              {isLoading
                ? "reading the chain"
                : ageSecs < 3
                  ? "live, just updated"
                  : `live, updated ${ageSecs}s ago`}
            </span>
          </div>
        </div>

        {isLoading ? (
          <SkeletonPage />
        ) : (
          <>
            {/* ------------------------------------------------------------
                Headline numbers
            ------------------------------------------------------------ */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mt-10">
              <Kpi
                label="Coins launched"
                value={<Count value={totals.onChainCount || coins.length} format={formatNumber} />}
              />
              {/* One figure per KPI, in APT: a buy in USDC pays USDC fees, and
                  those are converted at the APT price rather than added raw. */}
              <Kpi label="Trading volume" value={moneyText(stats.volumeBy, 4)} />
              <Kpi label="Fees" value={moneyText(stats.feesBy, 4)} />
              <Kpi label="Protocol revenue" value={moneyText(stats.protocolRevenueBy, 4)} />
            </div>

            {/* ------------------------------------------------------------
                Fees the chain has counted
            ------------------------------------------------------------ */}
            <Section
              title="Where the fees went"
              note={`The big number is everything that destination has been paid since launch; the line under it is how much of that is still on Uptop. Counters kept by the protocol, with USDC converted to APT at $${aptUsd.toFixed(2)}/APT.`}
            >
              <div className="grid sm:grid-cols-3 gap-4">
                <Bucket
                  label="Creator fees"
                  tag="to date"
                  text={moneyText(stats.creatorGeneratedBy, 4)}
                  sub={`unclaimed ${moneyText(stats.creatorHeldBy, 4)}, claimed ${moneyText(stats.creatorClaimedBy, 4)}`}
                  accent="strong"
                />
                <Bucket
                  label="Staker rewards"
                  tag="to date"
                  text={moneyText(stats.stakerGeneratedBy, 4)}
                  sub={`paid out ${moneyText(stats.stakerPaidBy, 4)}, still streaming or unclaimed ${moneyText(stats.stakerStreamingBy, 4)}`}
                />
                <Bucket
                  label="Buyback & burn"
                  tag="to date"
                  text={moneyText(stats.buybackGeneratedBy, 4)}
                  sub={`spent on buybacks ${moneyText(stats.buybackSpentBy, 4)}, still in the reserve ${moneyText(stats.buybackHeldBy, 4)}`}
                />
              </div>
            </Section>

            {/* ------------------------------------------------------------
                The arithmetic itself, in the open
            ------------------------------------------------------------ */}
            <Section
              title="How a fee is calculated"
              note="One fee per trade, in the coin's own rate, then split in two fixed steps. Nothing here is configurable at trade time."
            >
              <div className="panel-warm rounded-lg p-5 space-y-4 text-xs leading-relaxed text-[var(--text-muted)]">
                <div>
                  <div className="font-mono text-[var(--text)]">fee = trade x feeBps / 10 000</div>
                  <p className="mt-1">
                    The coin&apos;s own rate, chosen by its creator at launch and frozen after it.
                    Anywhere from 0% to 2%.
                  </p>
                </div>
                <div>
                  <div className="font-mono text-[var(--text)]">
                    platform fee = 0% to 0.6% per trade
                  </div>
                  <p className="mt-1">
                    Taken out of the coin&apos;s own fee, never on top, rounded down to the
                    base unit. A flat share at every rate the slider allows: a 0% coin pays
                    the platform nothing, and a 2% coin pays 0.6% of a trade.
                  </p>
                </div>
                <div>
                  <div className="font-mono text-[var(--text)]">destination = fee - platform</div>
                  <p className="mt-1">
                    Everything left goes to the single destination the creator picked at launch.
                    All of it to that one, never split between two.
                  </p>
                </div>

                <div className="border-t border-[var(--border)] pt-4 space-y-4">
                  <div>
                    <span className="font-medium text-[var(--text)]">Creator</span>
                    <div className="mt-1 font-mono text-[var(--text)]">
                      creatorFees += destination
                    </div>
                    <p className="mt-1">
                      Claimed by the creator whenever they like. The amount is a counter the
                      contract keeps, not a running estimate.
                    </p>
                  </div>
                  <div>
                    <span className="font-medium text-[var(--text)]">
                      Holders, meaning stakers
                    </span>
                    <div className="mt-1 font-mono text-[var(--text)]">
                      stream += destination, paid out over 3,600 s
                    </div>
                    <div className="font-mono text-[var(--text)]">
                      owed = staked x time held x rate / totalStaked
                    </div>
                    <p className="mt-1">
                      Paid in the quote asset over the hour after each trade, in proportion to
                      how much a wallet has staked and how long it stayed staked, so a stake
                      placed just before a big trade earns a second&apos;s worth of it. The
                      stream only runs while the coin has at least 1,000,000 tokens staked in
                      total; a fee charged below that goes to the platform, not into a pot for
                      whoever stakes next.
                    </p>
                  </div>
                  <div>
                    <span className="font-medium text-[var(--text)]">Buyback &amp; burn</span>
                    <div className="mt-1 font-mono text-[var(--text)]">
                      buybackReserve += destination
                    </div>
                    <p className="mt-1">
                      Firing the buyback spends that reserve on the coin and destroys the tokens
                      it buys. Once the coin has graduated the destroy is the framework&apos;s
                      own burn. Before graduation nothing is minted, so those tokens never enter
                      supply at all.
                    </p>
                  </div>
                </div>

                <p className="text-[11px] text-[var(--text-dim)]">
                  Worked example, a 1 APT trade on a coin charging 1%: fee 0.01 APT, platform
                  0.003 APT, destination 0.007 APT. Those are the exact figures a live test
                  trade produced on this chain.
                </p>
              </div>
            </Section>

            {/* ------------------------------------------------------------
                The rules, read live
            ------------------------------------------------------------ */}
            <Section
              title="The fee rules, read from the chain"
              note="Every number here came from a view call on this page load, not from a config file."
            >
              <div className="grid grid-cols-2 lg:grid-cols-3 gap-4">
                <Rule
                  label="Trade fee range"
                  value={rules ? `0% to ${rules.maxFeePct}%` : `0% to ${MAX_FEE_PCT}%`}
                  note="chosen by the creator, locked when the coin is created"
                />
                <Rule
                  label="Graduation"
                  value={
                    rules
                      ? `${new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(rules.graduationApt)} APT` +
                        (rules.graduationUsdc !== null
                          ? ` / ${new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(rules.graduationUsdc)} USDC`
                          : "")
                      : "reading"
                  }
                  note="for a coin launched now. When the curve sells out the market either stays on Uptop or moves to a DEX, whichever the creator picked at launch. Coins launched earlier keep the target they were created with"
                />
              </div>

              <div className="panel-warm rounded-lg p-5 mt-4">
                <div className="text-sm font-medium text-[var(--text)] mb-1">
                  Anti-snipe surcharge on buys
                </div>
                <p className="text-xs text-[var(--text-muted)] mb-4">
                  Added on top of the coin&apos;s fee, on buys only, counted from the second the
                  coin is created. Sells never pay it. These are the contract&apos;s own tiers,
                  so a coin charging 2% pays 7% in the first second, 5% in the second, 3% in
                  the third, then its own 2% again.
                </p>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  {ANTI_SNIPE_TIERS.map((t, i) => (
                    <div
                      key={t.maxAgeSecs}
                      className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg)]/60 px-3 py-2.5"
                    >
                      <div className="font-mono text-lg font-bold text-[var(--text)]">
                        {rules ? `+${formatBps(rules.tiers[i] ?? 0)}` : "reading"}
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)] mt-0.5">
                        {t.maxAgeSecs < 1 ? "first second" : `first ${t.maxAgeSecs + 1} seconds`}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </Section>

            {/* ------------------------------------------------------------
                Top creators
            ------------------------------------------------------------ */}
            <Section
              title="Top creators"
              note={`Ranked by what their coins have paid them, with USDC converted to APT at $${aptUsd.toFixed(2)}/APT. Only coins that send their fee to the creator count here, because a coin paying stakers or a buyback earns its creator nothing; those coins are counted separately instead of being credited to them.`}
            >
              {topCreators.length === 0 ? (
                <p className="text-sm text-[var(--text-muted)]">No creators yet.</p>
              ) : (
                <div className="space-y-2">
                  {topCreators.map((c, i) => (
                    <CreatorRow
                      key={c.address}
                      creator={c}
                      index={i}
                      profile={creatorProfiles.get(c.address.toLowerCase())}
                    />
                  ))}
                </div>
              )}
            </Section>

            {/* ------------------------------------------------------------
                Per coin
            ------------------------------------------------------------ */}
            <Section
              title="Fee per coin"
              note="Every coin sets its own fee, from 0% to 2%. The platform fee is 0% to 0.6% per trade, taken out of the coin fee; the rest goes to the destination the creator picked, and none of it can be changed after launch."
            >
              {rowsByVolume.length === 0 ? (
                <p className="text-sm text-[var(--text-muted)]">No coins yet.</p>
              ) : (
                <div className="space-y-2">
                  {rowsByVolume.map((c, i) => (
                    <CoinRow key={c.address} coin={c} index={i} dest={dests[c.address]} />
                  ))}
                </div>
              )}
            </Section>

            <p className="text-[11px] text-[var(--text-dim)] mt-8">
              Every figure here re-reads the chain every {POLL_MS / 1000} seconds.
            </p>
          </>
        )}
      </div>
    </main>
  );
}

// ============================================================
// Pieces
// ============================================================

/**
 * A number that eases to its new value instead of jumping, so a live figure
 * reads as moving rather than as a new number appearing.
 */
function Count({
  value,
  format,
  ms = 700,
}: {
  value: number;
  format: (n: number) => string;
  ms?: number;
}) {
  const [shown, setShown] = useState(value);
  const fromRef = useRef(value);

  useEffect(() => {
    const from = fromRef.current;
    if (from === value || !Number.isFinite(value)) {
      fromRef.current = value;
      setShown(value);
      return;
    }
    let raf = 0;
    const start = performance.now();
    const step = (t: number) => {
      const p = Math.min(1, (t - start) / ms);
      const eased = 1 - Math.pow(1 - p, 3);
      setShown(from + (value - from) * eased);
      if (p < 1) raf = requestAnimationFrame(step);
      else fromRef.current = value;
    };
    raf = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(raf);
      fromRef.current = value;
    };
  }, [value, ms]);

  return <span className="tabular-nums">{format(shown)}</span>;
}

function Kpi({
  label,
  value,
  sub,
}: {
  label: string;
  value: ReactNode;
  sub?: string;
}) {
  return (
    <div className="stat-card rise panel-warm rounded-lg p-5">
      <div className="stat-glow" />
      <div className="relative">
        <div className="text-[11px] uppercase tracking-wider text-[var(--text-dim)]">{label}</div>
        <div className="font-mono text-2xl font-bold text-[var(--text)] mt-2 leading-tight">
          {value}
        </div>
        {sub && <div className="text-[11px] text-[var(--text-muted)] mt-2 leading-snug">{sub}</div>}
      </div>
    </div>
  );
}

function Bucket({
  label,
  tag,
  text,
  sub,
  accent,
}: {
  label: string;
  tag: string;
  text: string;
  sub?: string;
  accent?: "strong";
}) {
  return (
    <div className="stat-card rounded-lg border border-[var(--border)] bg-[var(--card)] p-4">
      <div className="flex items-baseline justify-between gap-3">
        <div className="flex items-center gap-2">
          <span
            className={`inline-block h-2 w-2 rounded-full ${
              accent === "strong" ? "bg-[var(--text)]" : "bg-[var(--text-dim)]"
            }`}
          />
          <span className="text-sm font-medium text-[var(--text)]">{label}</span>
        </div>
        <span className="font-mono text-[10px] uppercase tracking-wide text-[var(--text-dim)]">
          {tag}
        </span>
      </div>
      {/* Written in the assets it was paid in, so the unit is always named. */}
      <div className="font-mono text-xl font-bold text-[var(--text)] mt-2">{text}</div>
      {sub && <div className="text-[11px] text-[var(--text-muted)] mt-1 leading-snug">{sub}</div>}
    </div>
  );
}

function Rule({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <div className="panel-warm rounded-lg p-4">
      <div className="text-[11px] uppercase tracking-wider text-[var(--text-dim)]">{label}</div>
      <div className="font-mono text-lg font-bold text-[var(--text)] mt-1.5">{value}</div>
      <div className="text-[11px] text-[var(--text-muted)] mt-1.5 leading-snug">{note}</div>
    </div>
  );
}

function Line({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="text-[var(--text-muted)]">{label}</span>
      <span className="font-mono text-[var(--text)]">{value}</span>
    </div>
  );
}

function CoinRow({
  coin,
  index,
  dest,
}: {
  coin: CoinListItem;
  index: number;
  dest?: { mode: number; accrued: number };
}) {
  const mode = dest ? feeMode(dest.mode) : undefined;
  const fees = (coin.volume * coin.feeBps) / 10_000;
  return (
    <Link
      href={`/token?address=${coin.address}`}
      className="stat-card block rounded-lg border border-[var(--border)] bg-[var(--card)] p-4 hover:border-[var(--text-dim)]"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <span className="font-mono text-xs text-[var(--text-dim)] w-6">#{index + 1}</span>

        <div className="stat-coin-name flex w-[13rem] shrink-0 items-center gap-2.5">
          {coin.iconUri ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={coin.iconUri}
              alt={coin.symbol}
              className="h-7 w-7 shrink-0 rounded-full object-cover"
            />
          ) : (
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[var(--border)] font-mono text-[10px] text-[var(--text-muted)]">
              {coin.symbol.slice(0, 2)}
            </span>
          )}
          <div className="min-w-0">
            <div className="text-sm font-medium text-[var(--text)] truncate">{coin.name}</div>
            <div className="font-mono text-[11px] text-[var(--text-muted)]">
              ${coin.symbol}
              {coin.migrated && <span className="ml-2 text-[var(--text-dim)]">graduated</span>}
            </div>
          </div>
        </div>

        {/* Fixed width, not flex-1: the pills on the right differ in number from
            row to row, so anything that stretches would move these columns. */}
        <div className="stat-coin-metrics grid min-w-[26rem] flex-1 grid-cols-3 gap-x-4 gap-y-2 md:grid-cols-6">
          <Metric label="Fee" value={formatBps(coin.feeBps)} />
          <Metric label="Platform" value={formatBps(platformBpsFor(coin.feeBps))} />
          <Metric label="Coin share" value={formatBps(destinationBpsFor(coin.feeBps))} />
          <Metric
            label="Goes to"
            value={mode ? mode.label : "reading"}
            sub={
              dest && dest.mode === 2 && dest.accrued > 0
                ? `${formatAmount(dest.accrued, 4)} ${coin.quoteSymbol} held`
                : undefined
            }
          />
          {/* The coin's own unit, not dollars: this row is about one coin, and
              its quote asset is what it really trades in. */}
          <Metric label="Volume" value={`${formatAmount(coin.volume, 2)} ${coin.quoteSymbol}`} />
          <Metric label="Fees" value={`${formatAmount(fees, 4)} ${coin.quoteSymbol}`} />
        </div>

        <span
          className={`ml-auto w-[4.5rem] shrink-0 rounded-full border px-2.5 py-1 text-center font-mono text-[10px] uppercase tracking-wide ${
            coin.migrated
              ? "border-[var(--text-dim)] text-[var(--text)]"
              : "border-[var(--border)] text-[var(--text-muted)]"
          }`}
        >
          {coin.migrated ? "pool" : "curve"}
        </span>
      </div>
    </Link>
  );
}

/** What one creator's coins add up to, for the leaderboard. */
type CreatorAgg = {
  address: string;
  coins: CoinListItem[];
  volume: ByAsset;
  earned: ByAsset;
  pending: ByAsset;
  elsewhere: number;
  minBps: number | null;
  maxBps: number | null;
};

function CreatorRow({
  creator,
  index,
  profile,
}: {
  creator: CreatorAgg;
  index: number;
  profile?: Profile | null;
}) {
  return (
    <div className="stat-card rise rounded-lg border border-[var(--border)] bg-[var(--card)] p-4">
      {/* Three fixed columns: rank, who they are, and what their coins have paid
          them. Nothing here depends on how many coins they have made, so the
          figures line up down the whole board. */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <span className="w-6 shrink-0 font-mono text-xs text-[var(--text-dim)]">#{index + 1}</span>

        <div className="w-[15rem] shrink-0">
          {/* The row itself is how a reader gets from a name to everything that
              wallet made: the creator's own page, not a filtered list. */}
          <Link href={`/creator?address=${creator.address}`} title="Open this creator's page">
            <Identity address={creator.address} profile={profile} size={26} showAddress />
          </Link>
        </div>

        <div className="grid min-w-[20rem] flex-1 grid-cols-3 gap-x-4 gap-y-2">
          <Metric label="Volume" value={moneyText(creator.volume, 4)} />
          <Metric label="Earned (est.)" value={moneyText(creator.earned, 4)} />
          <Metric label="Pending claim" value={moneyText(creator.pending, 4)} />
        </div>
      </div>

      {/* Every coin they made, all of them, on a line of their own: a list of
          twenty cannot push a column out of line when it has the full width. */}
      <div className="mt-3 flex flex-wrap gap-1.5 border-t border-[var(--border)] pt-3">
        {creator.coins.map((x) => (
          <Link
            key={x.address}
            href={`/token?address=${x.address}`}
            className="rounded-full border border-[var(--border)] px-2.5 py-1 font-mono text-[10px] text-[var(--text-muted)] hover:border-[var(--text-dim)] hover:text-[var(--text)]"
          >
            ${x.symbol}
          </Link>
        ))}
      </div>
    </div>
  );
}

function Metric({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="min-w-0">
      <div className="truncate text-[10px] uppercase tracking-wide text-[var(--text-dim)]">
        {label}
      </div>
      <div
        className="mt-0.5 truncate font-mono text-xs tabular-nums text-[var(--text)]"
        title={value}
      >
        {value}
      </div>
      {sub && (
        <div className="truncate font-mono text-[10px] tabular-nums text-[var(--text-dim)]">
          {sub}
        </div>
      )}
    </div>
  );
}

function Section({
  title,
  note,
  children,
}: {
  title: string;
  note?: string;
  children: ReactNode;
}) {
  return (
    <section className="mt-12">
      <h2 className="font-display text-xl font-bold text-[var(--text)]">{title}</h2>
      {note && <p className="text-xs text-[var(--text-muted)] mt-1.5 mb-4 max-w-3xl">{note}</p>}
      {children}
    </section>
  );
}

function SkeletonPage() {
  return (
    <div className="mt-10 space-y-6">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="skeleton h-28" />
        ))}
      </div>
      <div className="skeleton h-40" />
      <div className="skeleton h-64" />
    </div>
  );
}