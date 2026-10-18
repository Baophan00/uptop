"use client";

import { Suspense, useState, useEffect, useCallback } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { useWallet } from "@aptos-labs/wallet-adapter-react";
import { WalletButton, useNetworkBlock } from "@/lib/aptos";
import { SocialLink, SocialMarks } from "@/components/SocialIcons";
import { explorerAccountUrl, fetchCustodyAddress } from "@/lib/custody";
import { useLaunchpad } from "@/lib/launchpad";
import { safeHttpUrl } from "@/lib/links";
import { CoinIcon } from "@/components/CoinIcon";
import {
  type BuybackLog,
  fetchBuybackLog,
  fetchBuybackRunner,
  fetchStationRoute,
  fetchThalaEstimate,
  fetchBuybackRun,
  fetchBuybackTxHash,
  balanceOf, fetchChatMessages, fetchCoinPage, fetchCoinVenue, fetchFeeDestination, fetchFeeModel, fetchMinQuoteIn, fetchPosition, fetchSelloutQuote, fetchStreamState, fetchTradeEstimate, fetchWalletPage, formatAddress, formatNumber, formatPrice, formatUsd, marketCapUsd, normalizeAssetType, timeAgo, type ChatMessage, type CoinDetail, type Estimate, type FeeDestination, type FeeModel, type Holder, type MarketPoint, type Position, type ReadMeta, type StreamState, type Trade,
} from "@/lib/data";
import { mergeTradeRows, sameTrade } from "@/lib/trades";
import { indexerStatus, type IndexerStatus } from "@/lib/indexer";
import { fromBaseUnits, shareOfBalance } from "@/lib/amounts";
import {
  EXPLORER_NETWORK,
  NETWORK,
  NETWORK_NAME,
  IS_MAINNET,
  TOKEN_DECIMALS,
  TOKEN_DECIMALS_SCALE,
  explorerUrl,
  feeMode,
  formatAmount,
  formatBps,
  testCoinNote,
  totalBuyBps,
} from "@/lib/config";
import { APT_USD_FALLBACK, fetchAptPriceUsd } from "@/lib/price";
import {
  TIMEFRAMES,
  TIMEFRAME_SECS,
  changeAccent,
  changePct,
  formatChange,
  formatFromLaunch,
  fromLaunchAccent,
  pricePerToken,
  type Timeframe,
} from "@/lib/curve";
import { formatUtcStamp } from "@/lib/time";
import {
  fetchDexAmountOut,
  fetchVenueFor,
  fetchVenueHolders,
  fetchVenueTrades,
  type VenueView,
} from "@/lib/venues";
import dynamic from "next/dynamic";
import Identity from "@/components/Identity";
import { useProfiles } from "@/lib/profile";

// The chart is the only thing on the page that pulls in the charting library and
// it is the heaviest import here, so it is loaded as its own chunk: the price,
// the curve panel and the trade panel paint without waiting for it.
const TradingChart = dynamic(() => import("@/components/TradingChart"), {
  ssr: false,
  loading: () => <div className="h-[300px]" />,
});

type Tab = "trades" | "holders" | "chat" | "info";

/**
 * Slippage tolerance choices on the trade form, in percent off the on-chain
 * estimate. 5% is the default: tight enough to protect the trader, loose enough
 * that an ordinary delay between quoting and signing does not revert the trade.
 */
const SLIPPAGE_CHOICES = [0.5, 1, 5, 10];

/**
 * True when a transaction reverted on the contract's slippage floor.
 *
 * The module declares `E_SLIPPAGE_EXCEEDED: u64 = 17` (0x11) and the node
 * renders the abort as `… ::launchpad: E_SLIPPAGE_EXCEEDED(0x11)`, so the error
 * name — or the code that follows it — identifies it. Any other failure stays a
 * plain error and is shown as-is.
 */
function isSlippageAbort(raw: string): boolean {
  return raw.includes("E_SLIPPAGE_EXCEEDED") || /\b0x11\b/i.test(raw);
}

/** The wallet action in flight: one at a time, each button reads its own. */
type PendingAction =
  | ""
  | "trade"
  | "chat"
  | "claimFees"
  | "buyback"
  | "stake"
  | "claimRewards";

export default function TokenPage() {
  return (
    <Suspense fallback={<Fallback text="Loading coin…" />}>
      <CoinView />
    </Suspense>
  );
}

function CoinView() {
  const search = useSearchParams();
  const address = search.get("address") ?? "";
  const { connected, account } = useWallet();
  /** Non-null when the connected wallet is on a network this app cannot sign for. */
  const networkBlock = useNetworkBlock();
  const {
    buy, sell, buyAndStake, buyWithMin, sellWithMin, swapOnVenue, buyViaVenue, sellViaVenue,
    buyViaStation, sellViaStation,
    executeBuybackVenue, claimCreatorFees, sendChatMessage,
    stake, unstake, claimRewards, executeBuyback,
    isLoading, error,
  } = useLaunchpad();

  const [coin, setCoin] = useState<CoinDetail | null>(null);
  const [series, setSeries] = useState<MarketPoint[]>([]);
  // Default to 5m: the chart's own axis, its buckets and every stamp on the page
  // are UTC, and a 5-minute bucket is the first one that reads as a chart rather
  // than as a tick-by-tick walk, while still showing a launch minutes old.
  const [timeframe, setTimeframe] = useState<Timeframe>("5m");
  const [copied, setCopied] = useState(false);
  /**
   * Whether a buy is staked in the same transaction. On by default: a buy whose
   * tokens sit in the wallet is not a staker when its own fee is booked, so the
   * buyer misses fees they paid for. A handed-over coin has no pool here, so the
   * option is not offered for it.
   */
  const [stakeBuy, setStakeBuy] = useState(true);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [trades, setTrades] = useState<Trade[]>([]);
  const [holders, setHolders] = useState<Holder[]>([]);
  /**
   * Health of the last indexer-backed read for each section. These let the UI
   * say "can't reach the indexer, retrying" instead of claiming there is no
   * data — the failure that read as an empty board while the chain was fine.
   */
  const [tradesMeta, setTradesMeta] = useState<ReadMeta>({ stale: false, unavailable: false });
  const [holdersMeta, setHoldersMeta] = useState<ReadMeta>({ stale: false, unavailable: false });
  /**
   * The coin's current holders, when its liquidity is on a venue: read from the
   * chain's balances instead of the contract's own book, which stops at the
   * handover. Null means the contract's list is the right one.
   */
  const [venueHolders, setVenueHolders] = useState<Holder[] | null>(null);
  /**
   * The venue's own holders when the liquidity moved there, otherwise the
   * contract's book. Same shape either way.
   */
  const holderRows = venueHolders ?? holders;
  const [seriesMeta, setSeriesMeta] = useState<ReadMeta>({ stale: false, unavailable: false });
  /** Global indexer cooldown, so the retry countdown can be shown. */
  const [indexer, setIndexer] = useState<IndexerStatus>(() => indexerStatus());
  /** The wallet's balances, from one `wallet_page` read; these size the % buttons. */
  const [balances, setBalances] = useState<Record<string, number>>({});
  /** True while the balance read is in flight. */
  const [balanceReading, setBalanceReading] = useState(false);
  /** APT/USD, for the market-cap conversion. Starts at the last-known value. */
  const [aptUsd, setAptUsd] = useState(APT_USD_FALLBACK);
  const [feeDest, setFeeDest] = useState<FeeDestination | null>(null);
  /** The coin's own fee split, read straight from `fee_model(token)`. */
  const [feeModel, setFeeModel] = useState<FeeModel | null>(null);
  /** This wallet's stake and unclaimed reward for the coin, from `position_info`. */
  const [position, setPosition] = useState<Position>({ staked: 0, pending: 0, stakedRaw: "0" });
  /** The coin's reward stream: what is still flowing and what it has paid. */
  const [stream, setStream] = useState<StreamState | null>(null);
  /** The amount typed into the stake box, in whole tokens. */
  const [stakeAmount, setStakeAmount] = useState("");
  /** Which side of the staking pool the amount applies to. One amount field,
   *  one slider, one button: what the slider is a percentage OF depends on it. */
  const [stakeMode, setStakeMode] = useState<"stake" | "unstake">("stake");
  /**
   * The real quote this coin must raise to sell out, read from the chain
   * (`sellout_quote_for`). null until it answers, or when the read fails, in
   * which case the copy stays generic rather than showing a made-up figure.
   */
  const [selloutQuote, setSelloutQuote] = useState<number | null>(null);

  /**
   * The venue this coin's market was set to at creation, read from the contract
   * itself (0 here, 1 ThalaSwap V2, 2 Hyperion). Null means the package on chain
   * has no such record, which is not the same answer as any of the three: the
   * copy under the progress bar says the historic default for that case only.
   */
  const [coinVenue, setCoinVenue] = useState<number | null>(null);
  /** What the curve would return for the amount currently typed. */
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  /**
   * The (side, size) the current `estimate` was read for. A slippage floor may
   * only be taken from an estimate that matches the trade about to be sent —
   * an estimate left over from a previous amount would bound the wrong order.
   */
  const [estimateFor, setEstimateFor] = useState<{ side: "buy" | "sell"; amount: number } | null>(null);
  /** True while the debounced estimate read is in flight, so the "no floor"
   *  note does not flash in the ~350ms before the estimate lands. */
  const [estimateLoading, setEstimateLoading] = useState(false);
  /** Slippage tolerance, in percent off the on-chain estimate. Default 5%. */
  const [slippage, setSlippage] = useState(5);
  /** Rows placed from a chain estimate, shown until the indexer confirms. */
  const [pendingTrades, setPendingTrades] = useState<Trade[]>([]);
  /** True while re-reading after a transaction, waiting for the indexer. */
  const [syncing, setSyncing] = useState(false);
  const [loading, setLoading] = useState(true);
  /**
   * True when the last attempt to read the coin itself FAILED (network, rate
   * limit) as opposed to ANSWERED "no such coin". The two must not be shown as
   * the same thing: one is a coin that does not exist, the other is a coin that
   * does exist and could not be fetched this second.
   */
  const [coinUnreadable, setCoinUnreadable] = useState(false);
  const [tab, setTab] = useState<Tab>("trades");

  const [side, setSide] = useState<"buy" | "sell">("buy");

  /**
   * The venue holding this coin's liquidity, once it has been handed over.
   * Null means the coin still trades against the pool held on Uptop,
   * which is the only other place a graduated coin's pool can be.
   */
  const [venue, setVenue] = useState<VenueView | null>(null);

  /**
   * The custody account, for the "check the pool yourself" link on a graduated
   * coin. Null until the resource read lands, and on a build whose package has
   * no vault yet.
   */
  const [custody, setCustody] = useState<string | null>(null);

  /**
   * The vault's own balance of this coin, read from the chain. With the supply
   * minted up front, the curve's unsold tokens sit in that account as a real
   * balance, so the holders table shows it like any other wallet: an address you
   * can open, 100% at launch. A coin created by an older package never had them
   * minted, this reads 0, and the row falls back to the curve's own counter.
   */
  const [vaultHeld, setVaultHeld] = useState<number | null>(null);

  useEffect(() => {
    let live = true;
    fetchCustodyAddress().then((addr) => {
      if (live) setCustody(addr);
    });
    return () => {
      live = false;
    };
  }, []);

  /**
   * The coin's trades on the venue, and whether the venue had more than this
   * read returned. The contract's own trade index stops at the handover, so
   * without this a handed-over coin shows trades up to graduation and nothing
   * after it.
   */
  const [venueTrades, setVenueTrades] = useState<{
    rows: Trade[];
    /** Quote traded on the venue, in base units, for the volume figure. */
    quoteBase: number;
    capped: boolean;
  } | null>(null);
  /**
   * The wallet action in flight, if any. One slot on purpose - two wallet
   * transactions at once is a mistake - but every button reads only its own
   * value, so pressing Claim can no longer put "Confirming…" on the Buy button.
   */
  const [pending, setPending] = useState<PendingAction>("");
  const [amount, setAmount] = useState("");
  const [msg, setMsg] = useState("");
  /**
   * The hash of the action that just confirmed. Every write on this page
   * returns one from the wallet, and a claim the user cannot check on chain is
   * a claim they have to take on trust, so it is surfaced next to the message.
   */
  const [txHash, setTxHash] = useState("");
  /**
   * Which panel the last message belongs to. Each panel reports its own action,
   * so a buyback run from the fees panel says so there instead of printing a
   * screen above the button that ran it.
   */
  const [msgWhere, setMsgWhere] = useState<"trade" | "fees" | "stake">("trade");
  const [chatText, setChatText] = useState("");

  /** Smallest buy that yields a whole token. The curve trades in whole lots. */
  const [minBuy, setMinBuy] = useState(0);

  const wallet = account?.address?.toString();

  /** Returns how many trades are now visible, so a post-tx poll can stop
   *  as soon as the indexer has caught up with the transaction just sent.
   *  `fresh` bypasses the indexer cache so a just-sent trade is seen at once. */
  const load = useCallback(async (fresh = false): Promise<number> => {
    if (!address) {
      setLoading(false);
      return 0;
    }
    // Without this guard a single failing read — a flaky indexer query is the
    // usual one — leaves the page on "Reading coin…" forever.
    // Every read settles on its own. This used to be a single Promise.all, so a
    // flaky indexer query rejected the whole batch: the coin itself was never
    // set and the page said "Coin not found" over a coin that is on chain, while
    // whichever tab lost the race stayed empty. Nothing here may blank a section
    // that did read successfully.
    let count = 0;
    /** Resolve to a value, or to `null` when the read itself failed. */
    const read = async <T,>(p: Promise<T>): Promise<{ ok: boolean; value: T | null }> => {
      try {
        return { ok: true, value: await p };
      } catch (e) {
        console.error("coin load: a read failed", e);
        return { ok: false, value: null };
      }
    };
    try {
      // ONE `coin_page` call replaces the separate coin-detail, holders, trades
      // and curve-params reads; ONE `wallet_page` call replaces the balance
      // reads. With the min-buy read below that is three view calls per refresh
      // — down from roughly ten — which keeps the page inside the node's shared
      // 25k-CU/300s anonymous budget.
      const page = await read(fetchCoinPage(address, 100, 30, timeframe, fresh));
      if (page.ok) {
        const p = page.value!;
        // The read ANSWERED — the address is either a coin or it is not.
        setCoinUnreadable(false);
        if (p.coin) {
          setCoin(p.coin);
          setTrades(p.trades.value);
          setTradesMeta({ stale: p.trades.stale, unavailable: p.trades.unavailable });
          count = p.trades.value.length;
          setHolders(p.holders.value);
          setHoldersMeta({ stale: p.holders.stale, unavailable: p.holders.unavailable });
          setSeries(p.series.value);
          setSeriesMeta({ stale: p.series.stale, unavailable: p.series.unavailable });
        } else {
          // A coin that does not exist: honest empty everywhere, no stale rows.
          setTrades([]);
          setTradesMeta({ stale: false, unavailable: false });
          setHolders([]);
          setHoldersMeta({ stale: false, unavailable: false });
          setSeries([]);
          setSeriesMeta({ stale: false, unavailable: false });
        }
      } else {
        // The aggregate read FAILED (rate limit, network). Keep every last good
        // value on screen and keep saying it is retrying — never clear state.
        setCoinUnreadable(true);
      }

      const coinNow = page.value?.coin ?? null;
      if (coinNow && custody) {
        // One read of the custody account for this token: the whole curve
        // remainder when the chain minted the supply up front.
        try {
          const vb = await read(fetchWalletPage(custody, [coinNow.address]));
          const raw = vb.value?.[normalizeAssetType(coinNow.address)];
          if (raw !== undefined) setVaultHeld(raw / TOKEN_DECIMALS_SCALE);
        } catch {
          // Leave the last good value; the counter-based row still renders.
        }
      }
      if (wallet && coinNow) {
        // `wallet_page` returns the wallet's APT plus the quote and token the
        // trade panel sizes against, in one call.
        setBalanceReading(true);
        try {
          const b = await read(fetchWalletPage(wallet, [coinNow.quoteMeta, coinNow.address], fresh));
          // Merge so a failed read never wipes a value we already had.
          if (b.value) setBalances((prev) => ({ ...prev, ...b.value }));
        } finally {
          setBalanceReading(false);
        }
      }
      if (coinNow) {
        const mb = await read(fetchMinQuoteIn(address, coinNow.quoteDecimals));
        if (mb.value !== null) setMinBuy(mb.value);
      }
    } catch (e) {
      console.error("coin load failed", e);
    } finally {
      setLoading(false);
    }
    return count;
  }, [address, wallet, timeframe, custody]);

  /**
   * The indexer trails the chain by a few seconds, so a single re-read right
   * after a confirmed transaction shows the old numbers. Check straight away
   * instead of sleeping first, then back off; give up after ~8s and leave the
   * background poll to it.
   */
  /**
   * Read the venue side of this coin: which venue holds its liquidity, the
   * venue's own trade history, and its current holders. Returns how many venue
   * trades it found, which is the count the post-trade wait watches.
   *
   * `force` bypasses the read caches and exists for exactly one caller: the
   * refresh right after a trade. Without it the caches — whose whole job is to
   * answer from the last read — would hand back the list from before the trade
   * that just happened.
   */
  const loadVenue = useCallback(
    async (force = false): Promise<number> => {
      if (!address) {
        setVenue(null);
        setVenueTrades(null);
        setVenueHolders(null);
        return 0;
      }
      const quoteMeta = coin?.quoteMeta ?? "";
      if (!quoteMeta) return 0;
      const v = await fetchVenueFor(address, quoteMeta, coin?.quoteDecimals ?? 8, force);
      setVenue(v);
      if (!v) {
        setVenueTrades(null);
        setVenueHolders(null);
        return 0;
      }
      const [history, holders] = await Promise.all([
        fetchVenueTrades(v.pool, address, quoteMeta, 200, force),
        fetchVenueHolders(address, 100, force),
      ]);
      setVenueHolders(holders);
      setVenueTrades(
        history
          ? {
              capped: history.capped,
              quoteBase: history.trades.reduce((s, t) => s + t.quoteAmountBase, 0),
              rows: history.trades.map((t) => ({
                id: `venue-${t.version}`,
                trader: t.trader,
                tokenAddress: address,
                type: (t.isBuy ? "buy" : "sell") as "buy" | "sell",
                // Already base units, which is what a trade row renders from.
                amount: t.tokenAmountBase,
                price: t.price,
                timestamp: t.timestamp,
                transactionHash: String(t.version),
              })),
            }
          : null
      );
      return history?.trades.length ?? 0;
    },
    [address, coin?.quoteMeta, coin?.quoteDecimals]
  );

  useEffect(() => {
    loadVenue();
  }, [loadVenue]);

  const syncAfterTx = useCallback(
    async (beforeTrades: number): Promise<boolean> => {
      setSyncing(true);
      let grew = false;
      try {
        // Two ways a trade can show up, and both are watched: a coin still
        // trading against the contract's own pool adds a row to the contract's
        // index, and a coin whose liquidity was handed to a venue adds one to
        // the venue's own history. Watching only the first is what made a
        // handed-over coin's trade look like it vanished: the wait ran out and
        // the row was dropped, with nothing to replace it.
        const waits = [0, 700, 900, 1200, 1500, 2000, 2000];
        let attempts = 0;
        for (const wait of waits) {
          if (wait) await new Promise((r) => setTimeout(r, wait));
          const contractRows = await load(true);
          // Only the first few venue reads go past the cache: each one is a
          // network call, and the page's reads share one budget with everything
          // else on it. After that the cache answers for free.
          const venueRows = await loadVenue(attempts++ < 3);
          if (contractRows + venueRows > beforeTrades) {
            grew = true;
            break;
          }
        }
      } finally {
        setSyncing(false);
      }
      return grew;
    },
    [load, loadVenue]
  );

  /**
   * Chat is its own read — a message count plus one `get_message` per message,
   * so an unknown number of view calls. It therefore runs ONLY while the chat
   * tab is open, never on the coin/wallet/min-buy refresh path, so a page that
   * is not looking at chat cannot spend the node's per-refresh budget on it.
   */
  const loadChat = useCallback(async () => {
    if (!address) return;
    try {
      setMessages(await fetchChatMessages(address));
    } catch (e) {
      console.error("chat load failed", e);
    }
  }, [address]);

  /**
   * Where the coin's fee goes, and how much buyback is waiting.
   *
   * Its own read, not part of `coin_page`, and it is re-read on the poll cycle
   * and after every write. It used to load once per address, which is why a
   * buyback left the spent reserve on screen until the page was reloaded by
   * hand, and why the numbers looked frozen.
   */
  const loadFees = useCallback(
    async (fresh = false): Promise<FeeDestination | null> => {
      if (!address) return null;
      try {
        const [d, m] = await Promise.all([
          fetchFeeDestination(address, fresh),
          fetchFeeModel(address, fresh),
        ]);
        setFeeDest(d);
        setFeeModel(m);
        return d;
      } catch {
        return null;
      }
    },
    [address]
  );

  /**
   * The fast tick. One `coin_page` view call carries the coin's own numbers —
   * price, market cap, volume, the trade log and the chart's series — so the
   * headline figures and the last point of the chart can move on a short
   * cadence without paying for the wallet and fee reads, which stay on the slow
   * cycle. `force` is required: the view cache is 30s, so a cached read every
   * few seconds would return the same numbers and the tick would do nothing.
   *
   * A failed fast read changes nothing — it must never blank a section the slow
   * read filled.
   */
  const loadHead = useCallback(async () => {
    if (!address) return;
    try {
      const p = await fetchCoinPage(address, 100, 30, timeframe, true);
      if (!p.coin) return;
      setCoinUnreadable(false);
      setCoin(p.coin);
      setTrades(p.trades.value);
      setTradesMeta({ stale: p.trades.stale, unavailable: p.trades.unavailable });
      setHolders(p.holders.value);
      setHoldersMeta({ stale: p.holders.stale, unavailable: p.holders.unavailable });
      setSeries(p.series.value);
      setSeriesMeta({ stale: p.series.stale, unavailable: p.series.unavailable });
    } catch (e) {
      console.error("coin head load failed", e);
    }
  }, [address, timeframe]);

  /**
   * Every wallet this page shows, in ONE `profiles_of` call: the creator, the
   * traders, the holders and the chat senders. One view per row would be more
   * than a hundred calls for a page like this.
   */
  const profiles = useProfiles(
    [
      coin?.creator ?? "",
      ...trades.map((t) => t.trader),
      ...holderRows.slice(0, 50).map((h) => h.address),
      ...messages.map((m) => m.sender),
    ].filter(Boolean)
  );

  useEffect(() => {
    // A fresh navigation reads immediately; the background poll is slow on
    // purpose. The hosted indexer caps anonymous traffic per IP (25k compute
    // units per 300s), so a 30s indexer poll stays under the budget where the
    // previous 10s one did not.
    load();
    loadFees();

    // Two cadences. The fast one is a single view call for the coin's own
    // numbers, so the price, the market cap, the volume and the chart move
    // every few seconds. The slow one also reads the wallet and the fee split,
    // which change far less often and cost more calls.
    const fast = setInterval(() => {
      if (!document.hidden) loadHead();
    }, 8_000);
    const slow = setInterval(() => {
      if (document.hidden) return;
      load();
      // The reserve and the fee destination move with trades, so they are
      // re-read on the same cycle instead of once per page load.
      loadFees(true);
    }, 30_000);

    // A background tab stops spending the node's budget on a screen nobody is
    // looking at. Coming back reads at once, so nothing looks stale.
    const onVisibility = () => {
      if (document.hidden) return;
      loadHead();
      load();
      loadFees(true);
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      clearInterval(fast);
      clearInterval(slow);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [load, loadFees, loadHead]);

  /**
   * Account change or disconnect: drop the previous account's balances and any
   * optimistic rows so nothing carries across wallets. `wallet` is the account
   * address, so this fires on a switch (and on disconnect, when it goes
   * undefined); `load` re-reads the new account's balances because its own
   * dependency list includes `wallet`, and `isCreator` is derived from the live
   * account, so the creator affordances collapse on their own the moment the
   * connected account no longer matches the coin's creator.
   */
  useEffect(() => {
    setBalances({});
    setPendingTrades([]);
    setEstimate(null);
    setEstimateFor(null);
    setEstimateLoading(false);
  }, [wallet]);

  /**
   * Track the global indexer cooldown so a limited read can show a live retry
   * countdown. Only re-renders while the value actually changes.
   */
  useEffect(() => {
    const id = setInterval(() => {
      setIndexer((prev) => {
        const next = indexerStatus();
        return next.limited === prev.limited &&
          next.retryInSeconds === prev.retryInSeconds
          ? prev
          : next;
      });
    }, 1000);
    return () => clearInterval(id);
  }, []);

  /**
   * Load chat while its tab is open, refreshing on the same 30s cadence. Off the
   * tab it never reads — the coin page's refresh stays at three view calls.
   */
  useEffect(() => {
    if (tab !== "chat") return;
    loadChat();
    const id = setInterval(loadChat, 30_000);
    return () => clearInterval(id);
  }, [tab, loadChat]);

  /** APT/USD for the market-cap conversion. Never blocks the page. */
  useEffect(() => {
    let alive = true;
    fetchAptPriceUsd().then((p) => {
      if (alive) setAptUsd(p);
    });
    return () => {
      alive = false;
    };
  }, []);

  /**
   * Where this coin's share of its fee goes, and its own fee split, are read by
   * `loadFees` above on the same cycle as the rest of the page.
   */

  /**
   * This wallet's stake and unclaimed reward for the coin (holders mode shows
   * them). Re-read when the coin changes, the wallet changes, or the coin's
   * pool moves. Silent on failure: a missing read leaves the last value in
   * place rather than claiming a zero.
   */
  useEffect(() => {
    if (!address || !wallet || feeDest?.mode !== 1) return;
    let alive = true;
    fetchPosition(wallet, address, coin?.quoteDecimals ?? 8).then((p) => {
      if (alive) setPosition(p);
    });
    return () => {
      alive = false;
    };
  }, [address, wallet, feeDest?.mode, coin?.quoteDecimals, coin?.totalStaked, coin?.totalRewarded]);

  /**
   * The coin's stream figures belong to the coin, not to the connected wallet, so
   * they load even before anyone connects: the panel can say how much is still
   * flowing and how long it has left.
   */
  useEffect(() => {
    if (!address || feeDest?.mode !== 1) return;
    let alive = true;
    fetchStreamState(address, coin?.quoteDecimals ?? 8, coin?.totalRewarded ?? 0).then((s) => {
      if (alive && s) setStream(s);
    });
    return () => {
      alive = false;
    };
  }, [address, feeDest?.mode, coin?.quoteDecimals, coin?.totalRewarded]);

  /**
   * The coin's real sell-out amount, read from the chain rather than hardcoded.
   * Keyed on the coin's quote decimals so it re-reads when the coin changes and
   * not on every poll. A failed or missing read leaves the copy generic.
   */
  const quoteDecimals = coin?.quoteDecimals;
  useEffect(() => {
    if (!address || quoteDecimals === undefined) return;
    let alive = true;
    fetchSelloutQuote(address, quoteDecimals).then((v) => {
      if (alive) setSelloutQuote(v);
    });
    return () => {
      alive = false;
    };
  }, [address, quoteDecimals]);

  /**
   * The coin's own venue record, read once per coin. Not polled: the contract
   * freezes it at creation and no path can change it afterwards, so a re-read
   * would only ever return the same value.
   */
  useEffect(() => {
    if (!address) return;
    let alive = true;
    fetchCoinVenue(address).then((v) => {
      if (alive) setCoinVenue(v);
    });
    return () => {
      alive = false;
    };
  }, [address]);

  /**
   * Ages must read as real time. The 10s trade poll re-renders anyway, but a
   * dedicated tick guarantees the AGE column advances at least every 30s even
   * if that poll is mid-flight or the indexer has stalled.
   */
  const [, forceAgeTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => forceAgeTick((t) => t + 1), 30_000);
    return () => clearInterval(id);
  }, []);


  /** Base units per whole unit of this coin's quote asset. */
  const quoteDecimalsScale = Math.pow(10, coin?.quoteDecimals ?? 8);

  /**
   * The coin's own fee and the chain's split of it. Read here, before the fill
   * preview, because the venue quote subtracts this fee before asking the DEX
   * what a trade returns: the number shown before signing has to be the number
   * the entry point will charge. Preferred from `fee_model(token)`; falls back
   * to the same values `coin_page` carried, so a failed read never blanks the
   * truth.
   */
  const feeBps = feeModel?.totalBps ?? coin?.feeBps ?? 0;
  const destinationFeeBps = feeModel?.destinationBps ?? coin?.destinationFeeBps ?? 0;

  /**
   * Live fill preview. Read from the contract, debounced so typing does not
   * fire a view call per keystroke.
   */
  useEffect(() => {
    if (!coin) return;
    const value = parseFloat(amount);
    if (!value || value <= 0) {
      setEstimate(null);
      setEstimateFor(null);
      setEstimateLoading(false);
      return;
    }
    let cancelled = false;
    setEstimateLoading(true);
    const id = setTimeout(async () => {
      // `fetchTradeEstimate` reads `buy_estimate` / `sell_estimate`. The
      // contract itself routes both to the pool once a coin is graduated, so
      // a graduated coin's quote is already the pool's answer. Nothing here
      // recomputes a price locally, and there is no separate price-estimate
      // call to point elsewhere.
      //
      // A coin whose liquidity was handed to a venue is the one exception: its
      // contract pool is empty, so the quote comes from the venue's router for
      // the same trade the venue will run.
      let e: Estimate | null = null;
      try {
        if (venue) {
          // A handed-over coin still pays its own fee, taken by this contract
          // before the trade reaches the venue: a buy swaps the net, a sell pays
          // the fee out of what the swap returns. The quote below is the same
          // arithmetic the entry point runs, so the fee shown before signing is
          // the fee actually charged.
          const quoteMeta = coin.quoteMeta ?? "";
          const uptopFeeBps = feeBps / 10_000;
          // Which venue answers: a coin whose market moved to the station's
          // venue is quoted by that venue's own preview, anything else by the
          // router of the DEX it was handed to. Either way the number comes off
          // the chain, and a failed read leaves the trade with no floor rather
          // than with a guessed one.
          const quoteOut = async (amountIn: number): Promise<number | null> => {
            if (stationRoute === 1) {
              return fetchThalaEstimate(address, quoteMeta, side, Math.floor(amountIn));
            }
            const from = side === "buy" ? quoteMeta : address;
            const to = side === "buy" ? address : quoteMeta;
            const raw = await fetchDexAmountOut(BigInt(Math.floor(amountIn)), from, to);
            return raw ? Number(raw.out) : null;
          };
          if (side === "buy") {
            const net = value * (1 - uptopFeeBps);
            const out = await quoteOut(net * quoteDecimalsScale);
            e = out !== null && out > 0
              ? { out: out / TOKEN_DECIMALS_SCALE, fee: value - net }
              : null;
          } else {
            const out = await quoteOut(value * TOKEN_DECIMALS_SCALE);
            const gross = out === null ? 0 : out / quoteDecimalsScale;
            e = gross > 0
              ? { out: gross * (1 - uptopFeeBps), fee: gross * uptopFeeBps }
              : null;
          }
        } else {
          e = await fetchTradeEstimate(address, side, value, coin.quoteDecimals);
        }
      } catch {
        // A failed read is a missing quote, not a pending one: clear the flag so
        // the form can say there is no floor instead of waiting forever.
        e = null;
      }
      if (cancelled) return;
      setEstimate(e);
      // Only an estimate with a real output and a matching (side, size) may be
      // turned into a floor; anything else falls back to the unbounded path.
      setEstimateFor(e && e.out > 0 ? { side, amount: value } : null);
      setEstimateLoading(false);
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(id);
    };
  }, [amount, side, coin, address, venue, feeBps]);

  /**
   * The trade's slippage floor, derived from the page's EXISTING estimate — no
   * new view call. It is only valid when the estimate in hand matches the side
   * and size about to be traded; any other case falls back to the unbounded
   * entry point, and the form says so rather than trading silently unbounded.
   */
  const parsedAmount = parseFloat(amount);
  const estimateUsable =
    !!estimate &&
    estimate.out > 0 &&
    !!estimateFor &&
    estimateFor.side === side &&
    estimateFor.amount === parsedAmount;
  /** Least the buyer/seller will accept after the tolerance, in whole out units. */
  const minReceived =
    estimateUsable && estimate ? estimate.out * (1 - slippage / 100) : null;

  const doTrade = async () => {
    const value = parseFloat(amount);
    if (!value || value <= 0 || !coin) return;
    if (side === "buy" && minBuy > 0 && value < minBuy) {
      setMsg(
        `Too small. The smallest buy that yields a token is ${minBuy.toPrecision(4)} ${coin.quoteSymbol}.`
      );
      return;
    }
    // No matching estimate means no floor: the fallback entry points buy() and
    // sell() carry no min-received argument, so the trade would sign with the
    // user exposed to the whole move of the pool. Refuse instead of sending it.
    if (minReceived === null) {
      setMsgWhere("trade");
      setMsg(
        "No live quote for this size yet, so this trade has no slippage floor and was not sent. Wait a second and try again."
      );
      return;
    }
    setMsg("");
    setTxHash("");
    setMsgWhere("trade");
    setPending("trade");
    try {
      const ref = {
        token: address,
        quoteId: coin.quote,
        quoteMeta: coin.quoteMeta,
      };
      // Bound from the matching on-chain estimate; otherwise use the plain
      // entry point (the pre-sign note already told the user this trade has no
      // floor) rather than blocking the trade.
      const bound = estimateUsable && minReceived !== null ? minReceived : null;
      // A handed-over coin has no pool left in this contract, so the trade goes
      // to the venue holding the liquidity. The floor works identically: it is
      // the least the trader will accept and the venue reverts below it.
      // A handed-over coin keeps its own fee: the trade is routed through this
      // contract, which takes the fee and hands the rest to the venue's router.
      // Swapping on the venue directly is still possible and pays Uptop nothing.
      const stakeThisBuy =
        side === "buy" && !venue && stakeBuy && feeDest?.mode === 1;
      const res =
        stationRoute === 1
          ? side === "buy"
            ? await buyViaStation(ref, value, bound)
            : await sellViaStation(ref, value, bound)
          : venue
        ? side === "buy"
          ? await buyViaVenue(ref, value, bound)
          : await sellViaVenue(ref, value, bound)
        : side === "buy"
          ? stakeThisBuy
            ? await buyAndStake(ref, value, bound ?? 0)
            : bound !== null
              ? await buyWithMin(ref, value, bound)
              : await buy(ref, value)
          : bound !== null
            ? await sellWithMin(ref, value, bound)
            : await sell(ref, value);
      setTxHash(res?.hash ?? "");
      setAmount("");
      // A trade moves numbers this coin's own panel reads — the buyback reserve
      // among them — and every one of those reads is cached, so the page asks
      // again past the cache. Without this the burn control only lit up after a
      // manual refresh, and only for its own trades.
      await loadFees(true);
      // A staked buy changes the position, and the effect that reads a position
      // only runs when its inputs change, so it is re-read here — past the view
      // cache, or it would answer with what was true before the transaction.
      if (stakeThisBuy && wallet) {
        setPosition(await fetchPosition(wallet, address, coin?.quoteDecimals ?? 8, true));
      }

      // Show the fill immediately from the chain estimate; the indexer takes a
      // few seconds and a blank row in that gap reads as "nothing happened".
      const est = estimate;
      if (est && est.out > 0) {
        setPendingTrades((prev) => [
          {
            id: `pending-${Date.now()}`,
            trader: wallet ?? "",
            tokenAddress: address,
            type: side,
            // `Trade.amount` is base units — the row divides by 1e6 to display —
            // so the estimate's whole-token figure has to be scaled up, or a
            // pending row reads a million times too small.
            amount: (side === "buy" ? est.out : value) * TOKEN_DECIMALS_SCALE,
            // Quote per token for the trade the estimate describes: a buy spends
            // quote to get `out` tokens, a sell does the reverse. Without it the
            // row sits there with an empty price column until the indexer has
            // the real one, which is what made a confirmed trade look unfinished.
            price: side === "buy" ? value / est.out : est.out / value,
            timestamp: Date.now() / 1000,
            transactionHash: "",
            pending: true,
          },
          ...prev,
        ]);
      }

      const before = trades.length + (venueTrades?.rows.length ?? 0);
      setMsg(side === "buy" ? "Buy confirmed" : "Sell confirmed");
      // The transaction has landed, so nothing below is worth holding the panel
      // for: waiting on the indexer here left the buttons disabled for seconds
      // after the trade was already on chain and on screen. The catch-up runs in
      // the background, and the reconciler drops the optimistic row the moment
      // the chain's own list carries the real one.
      setPending("");
      void (async () => {
        try {
          const arrived = await syncAfterTx(before);
          if (arrived) setPendingTrades([]);
        } catch {
          /* a failed catch-up leaves the optimistic row, marked pending */
        }
      })();
    } catch (e: any) {
      const raw = String(e?.message ?? "Trade failed");
      setMsg(
        isSlippageAbort(raw)
          ? "The price moved. Nothing was traded, try again."
          : raw.includes("E_BUY_TOO_SMALL") || /\babort\D*0xf\b/i.test(raw)
            ? `Too small. The smallest buy that yields a token is ${minBuy.toPrecision(4)} ${coin.quoteSymbol}.`
            : raw
      );
    } finally {
      setPending("");
    }
  };

  const doChat = async () => {
    if (!chatText.trim()) return;
    setPending("chat");
    setMsg("");
    try {
      await sendChatMessage(address, chatText.trim());
      setChatText("");
      await loadChat();
    } catch (e: any) {
      setMsg(e?.message ?? "Message failed");
    } finally {
      setPending("");
    }
  };

  const doClaim = async () => {
    setPending("claimFees");
    setMsg("");
    setTxHash("");
    setMsgWhere("fees");
    try {
      const res = await claimCreatorFees(address);
      setTxHash(res?.hash ?? "");
      setMsg("Creator fees claimed");
      await load(true);
      // The claim emptied the coin's creator fees, so the panel re-reads them
      // rather than leaving the claimed figure on screen.
      await loadFees(true);
    } catch (e: any) {
      setMsg(e?.message ?? "Claim failed");
    } finally {
      setPending("");
    }
  };

  /** Stake whole tokens into the coin's reward pool (holders mode). */
  const doStake = async () => {
    const whole = parseFloat(stakeAmount);
    if (!whole || whole <= 0) return;
    setPending("stake");
    setMsg("");
    setTxHash("");
    setMsgWhere("stake");
    try {
      const res = await stake(address, whole);
      setTxHash(res?.hash ?? "");
      setStakeAmount("");
      setMsg("Staked");
      await load(true);
      if (wallet)
        setPosition(
          await fetchPosition(wallet, address, coin?.quoteDecimals ?? 8, true)
        );
    } catch (e: any) {
      setMsg(e?.message ?? "Stake failed");
    } finally {
      setPending("");
    }
  };

  /** Withdraw whole tokens from the coin's reward pool. */
  const doUnstake = async () => {
    const whole = parseFloat(stakeAmount);
    if (!whole || whole <= 0) return;
    setPending("stake");
    setMsg("");
    setTxHash("");
    setMsgWhere("stake");
    try {
      const res = await unstake(address, whole);
      setTxHash(res?.hash ?? "");
      setStakeAmount("");
      setMsg("Unstaked");
      await load(true);
      if (wallet)
        setPosition(
          await fetchPosition(wallet, address, coin?.quoteDecimals ?? 8, true)
        );
    } catch (e: any) {
      setMsg(e?.message ?? "Unstake failed");
    } finally {
      setPending("");
    }
  };

  /** Claim the reward a stake has earned so far. */
  const doClaimRewards = async () => {
    setPending("claimRewards");
    setMsg("");
    setTxHash("");
    setMsgWhere("stake");
    try {
      const res = await claimRewards(address);
      setTxHash(res?.hash ?? "");
      setMsg("Rewards claimed");
      await load(true);
      if (wallet)
        setPosition(
          await fetchPosition(wallet, address, coin?.quoteDecimals ?? 8, true)
        );
    } catch (e: any) {
      setMsg(e?.message ?? "Claim failed");
    } finally {
      setPending("");
    }
  };

  /**
   * The coin's buyback history, read from the contract. Every visitor sees the
   * same figures, because they live on chain rather than in whichever browser
   * ran the last one.
   */
  const [buybackLog, setBuybackLog] = useState<BuybackLog | null>(null);
  /**
   * The transaction behind that last run, resolved from the chain. Null until
   * it resolves, and left null when it cannot be resolved, so the line only
   * carries a link that actually opens the burn it describes.
   */
  const [buybackTx, setBuybackTx] = useState<string | null>(null);
  /**
   * 1 when this coin's market has moved to the post-graduation venue, which is
   * where a mainnet graduation puts it. 0 (the answer on a chain without the
   * venue) keeps the trade in this contract's own pool.
   */
  const [stationRoute, setStationRoute] = useState<0 | 1>(0);
  useEffect(() => {
    if (!address) return;
    let alive = true;
    fetchStationRoute(address).then((r) => {
      if (alive) setStationRoute(r);
    });
    return () => {
      alive = false;
    };
  }, [address]);
  useEffect(() => {
    if (!address || feeDest?.mode !== 2) return;
    let alive = true;
    (async () => {
      const log = await fetchBuybackLog(address);
      if (!alive) return;
      setBuybackLog(log);
      if (!log) return;
      const hash = await fetchBuybackTxHash(await fetchBuybackRunner(address), log.lastAt);
      if (alive) setBuybackTx(hash);
    })();
    return () => {
      alive = false;
    };
  }, [address, feeDest?.mode]);

  /** Run the coin's buyback. Permissionless: anyone can call it. */
  const doBuyback = async () => {
    // The reserve before the call, so the result can say what actually moved.
    const before = feeDest?.buyback ?? 0;
    setPending("buyback");
    setMsg("");
    setTxHash("");
    setMsgWhere("fees");
    try {
      // A handed-over coin has no pool here, so the reserve is spent on the
      // venue instead: the same reserve, bought on the market that now exists,
      // with a floor taken from the venue's own quote for that size.
      let res;
      if (venue) {
        const quoteMeta = coin?.quoteMeta ?? "";
        const reserveUnits = feeDest?.buyback ?? 0;
        const quote = reserveUnits > 0
          ? await fetchDexAmountOut(BigInt(reserveUnits), quoteMeta, address)
          : null;
        const floor = quote ? Math.floor((Number(quote.out) * 95) / 100) : 0;
        if (floor <= 0) {
          setMsg("The venue has no quote for this reserve size yet, so nothing was spent. Try again shortly.");
          return;
        }
        res = await executeBuybackVenue(address, floor);
      } else {
        res = await executeBuyback(address);
      }
      setTxHash(res?.hash ?? "");
      await load(true);
      const after = await loadFees(true);
      // The chain's own record of what that transaction bought and took out.
      const run = await fetchBuybackRun(res?.hash ?? "");
      const log = await fetchBuybackLog(address, true);
      setBuybackLog(log);
      if (log) setBuybackTx(await fetchBuybackTxHash(await fetchBuybackRunner(address), log.lastAt));
      setMsg(
        buybackOutcome(
          before,
          after?.buyback ?? before,
          coin?.quoteDecimals ?? 8,
          run,
          coin?.graduated ?? false,
          coin?.symbol ?? "the coin",
          coin?.quoteSymbol ?? ""
        )
      );
    } catch (e: any) {
      setMsg(e?.message ?? "Buyback failed");
    } finally {
      setPending("");
    }
  };

  /** Copy the coin's contract address, with a brief visual confirmation. */
  const copyAddress = async () => {
    const value = coin?.address ?? address;
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      // Fallback for contexts where the async clipboard API is unavailable.
      try {
        const ta = document.createElement("textarea");
        ta.value = value;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      } catch {
        /* nothing else to try */
      }
    }
    // Confirm the tap either way — this only fires from a real user click.
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  /**
   * Retire an optimistic row.
   *
   * A row the client placed is dropped once the chain's own list carries a
   * newer fill on the same side — the trade is real and now has its real row —
   * or after three minutes, because a trade that never turns up in an index
   * must not sit in the list for ever pretending to be in flight. Both lists
   * count: the contract's index and the venue's history.
   */
  useEffect(() => {
    if (!pendingTrades.length) return;
    const nowSec = Date.now() / 1000;
    const real = [...trades, ...(venueTrades?.rows ?? [])];
    // The chain's own copy of THAT trade retires the row. Matching on the side
    // alone retired a row with somebody else's fill, and left the user's own
    // trade listed twice while it waited for its real row to land.
    const kept = pendingTrades.filter(
      (p) => nowSec - p.timestamp < 180 && !real.some((t) => sameTrade(p, t))
    );
    if (kept.length !== pendingTrades.length) setPendingTrades(kept);
  }, [trades, venueTrades, pendingTrades]);

  if (loading) return <Fallback text={`Reading coin from ${NETWORK_NAME}…`} />;

  if (!address || !coin) {
    return (
      <main className="max-w-6xl mx-auto px-6 py-16 text-center">
        <p className="font-serif text-xl text-[var(--text)] mb-4">
          {!address
            ? "No coin selected"
            : coinUnreadable
              ? "Can't reach Aptos right now, retrying"
              : "Coin not found"}
        </p>
        <Link href="/" className="btn-primary inline-block">Back to coins</Link>
      </main>
    );
  }

  const quoteLabel = coin.quoteSymbol;
  /** Non-empty only for the coins that were created to test the machinery. */
  const testNote = testCoinNote(coin.address);
  /** What this side of the trade pays out in: tokens on a buy, quote on a sell. */
  const outLabel = side === "buy" ? coin.symbol : quoteLabel;
  /** Where this coin's share of its fee goes, in words. */
  const destLabel = feeMode(feeDest?.mode ?? 0).label;
  /** "X% to the chosen destination". The platform's cut is stated on the create
      page; this line is only the coin's fee and where it is routed. */
  const feeEquation = `${formatBps(feeBps)} to ${destLabel}`;
  /** The coin's age in whole seconds, from its on-chain creation time. */
  const ageSecs = Math.max(0, Math.floor(Date.now() / 1000) - coin.createdAt);
  /** Still inside the three-second buy-surcharge window. */
  const inFirstWindow = ageSecs <= 2;
  /** The real buy fee right now: the coin's own fee plus the anti-snipe tier. */
  const buyFeeNowBps = totalBuyBps(feeBps, ageSecs);
  const isCreator =
    account?.address?.toString().toLowerCase() === coin.creator.toLowerCase();
  /** The coin's fungible-asset page on the Aptos explorer, testnet. */
  const explorerAssetUrl = `https://explorer.aptoslabs.com/fungible_asset/${coin.address}?network=${EXPLORER_NETWORK}`;

  /** The wallet's `wallet_page` balances, keyed the way `balanceOf` reads them. */
  const effectiveBalances = balances;
  const quoteBalance = balanceOf(
    effectiveBalances,
    coin.quote,
    coin.quoteMeta,
    coin.quoteDecimals
  );
  const tokenBalance =
    (effectiveBalances[normalizeAssetType(address)] ?? 0) / TOKEN_DECIMALS_SCALE;
  /** The same balance in base units: what a percentage has to be sized from. */
  const tokenBalanceRaw = BigInt(
    Math.trunc(effectiveBalances[normalizeAssetType(address)] ?? 0)
  );
  /** What the % buttons act on: quote to spend when buying, tokens when selling. */
  const spendable = side === "buy" ? quoteBalance : tokenBalance;
  const spendSymbol = side === "buy" ? quoteLabel : coin.symbol;

  /**
   * Size an order as a share of the wallet balance. Buying with APT reserves a
   * little for gas, otherwise "Max" builds a transaction that cannot pay for
   * itself.
   */
  const amountForPct = (pct: number) => {
    // A sell withdraws exactly the amount typed, so it is sized in base units
    // and floored. Rounding the balance up to six significant digits — which is
    // what this used to do — asks the wallet for a few units more than it holds,
    // and the simulation refuses the whole trade instead of clipping the excess:
    // a wallet holding 999999.6 tokens was asked for 1000000.
    if (side === "sell") {
      return shareOfBalance(tokenBalanceRaw, pct, TOKEN_DECIMALS);
    }
    let base = spendable;
    if (coin.quote === 1) base = Math.max(0, base - 0.02);
    const v = (base * pct) / 100;
    return v > 0 ? String(Number(v.toPrecision(6))) : "";
  };

  /** Size an order from a % button. It only ever fills the amount in. */
  const pickPct = (pct: number) => {
    const v = amountForPct(pct);
    if (v) setAmount(v);
  };

  /**
   * Why the % buttons are off, or "" when they work. Derived from the balance
   * rather than written on each click: a line that says the same thing the whole
   * time cannot blink while the buttons are being pressed.
   */
  const pctBlocked = !connected
    ? ""
    : amountForPct(10)
      ? ""
      : side === "buy" && coin.quote === 1 && quoteBalance > 0 && quoteBalance <= 0.02
        ? `Too little ${quoteLabel}. Keep ~0.02 ${quoteLabel} for gas.`
        : `Nothing to size. No ${spendSymbol} balance.`;

  // ----------------------------------------------------------
  // Staking (holders mode)
  // ----------------------------------------------------------

  /**
   * What the stake slider acts on: your holding when staking, your stake when
   * taking it back. Tokens already staked sit in the vault, so they are no
   * longer part of the balance.
   */
  const stakeBasis = stakeMode === "stake" ? tokenBalance : position.staked;

  /**
   * A slider position or a % button sets the amount as a share of the basis.
   * Max takes the basis itself, so the largest stake cannot round above what
   * the wallet actually has.
   */
  const stakeAmountForPct = (pct: number) => {
    if (stakeBasis <= 0) return "";
    if (pct >= 100) {
      // Same rule as a sell: Max is the balance itself, exactly, not a rounded
      // reading of it. Staking asks for the wallet's tokens, unstaking asks for
      // the position, and each has its own exact base-unit figure.
      return stakeMode === "stake"
        ? fromBaseUnits(tokenBalanceRaw, TOKEN_DECIMALS)
        : fromBaseUnits(
            position.stakedRaw ? BigInt(position.stakedRaw) : 0n,
            TOKEN_DECIMALS
          );
    }
    const v = (stakeBasis * pct) / 100;
    return v > 0 ? String(Number(v.toPrecision(6))) : "";
  };

  /** Where the typed amount sits between 0 and 100% of the basis. */
  const stakePct = (() => {
    const n = parseFloat(stakeAmount || "0");
    if (!stakeBasis || !n) return 0;
    return Math.max(0, Math.min(100, Math.round((n / stakeBasis) * 100)));
  })();

  /**
   * Something is waiting to be collected when the chain says so, the wallet is
   * on the right network and no transaction is in flight. These three decide
   * which panel buttons light up.
   */
  // Nothing new starts while a wallet action is in flight, whatever it is.
  const canClaimRewards =
    connected && pending === "" && !networkBlock && position.pending > 0;
  const canClaimCreator =
    connected && pending === "" && !networkBlock && (coin.creatorFees ?? 0) > 0;
  const canBuyback =
    connected && pending === "" && !networkBlock && (feeDest?.buyback ?? 0) > 0;
  /**
   * Whether the claim is worth showing as claimable at all, apart from whether
   * it can be pressed right now.
   *
   * These were one flag, so pressing Stake — which puts a transaction in flight
   * — turned the claim button grey and dropped its amount, as if the fees had
   * gone away while the reader was looking at them. The colour and the figure
   * belong to what the chain owes; only pressability belongs to the in-flight
   * action.
   */
  const rewardsWaiting = connected && !networkBlock && position.pending > 0;
  const creatorFeesWaiting = connected && !networkBlock && (coin.creatorFees ?? 0) > 0;
  const buybackWaiting = connected && !networkBlock && (feeDest?.buyback ?? 0) > 0;

  /** Market cap in dollars, converted at the live APT price for APT-quoted coins. */
  /**
   * What the pool panel shows, and what the market cap is measured against. A
   * handed-over coin's numbers come from the venue holding them now; every other
   * graduated coin reads the contract's own pool, which the coin page already
   * fetched. Both are the same quantity: the reserves on each side of the pool.
   */
  const poolQuote = venue ? venue.quote : coin.pool?.quote ?? 0;
  const poolTokens = venue ? venue.tokens : coin.pool?.tokens ?? 0;
  const poolPriceValue = venue ? venue.price : coin.pool?.price ?? 0;
  /**
   * One price precision for the whole page, fixed by the coin's own price, so
   * every price on it — the header, every row of the trade table — is the same
   * width. Falls back to the value's own magnitude when the coin's price has
   * not been read.
   */
  const priceAt = (value: number) =>
    formatPrice(value, poolPriceValue > 0 ? poolPriceValue : value);
  // The price is whole quote per whole token and supply is fixed at 1B.
  const mcapUsd = marketCapUsd(
    coin.quote,
    venue && poolPriceValue > 0 ? poolPriceValue * 1_000_000_000 : coin.marketCap,
    aptUsd
  );
  const mcapNote =
    coin.quote === 1 ? `converted at $${aptUsd.toFixed(2)}/APT` : `quoted in ${coin.quoteSymbol}`;

  /**
   * The move since launch: the price on screen (the venue's once a coin is
   * handed over, the curve's before that) against the price it opened at.
   */
  const launchPrice = venue && poolPriceValue > 0 ? poolPriceValue : coin.price;
  const fromLaunch = formatFromLaunch(coin.openingPrice, launchPrice);

  /**
   * A sentence for an unreadable or stale indexer read, or null when the read
   * was healthy — so a genuinely empty result can honestly read as empty.
   */
  const indexerNotice = (meta: ReadMeta, hasData: boolean): string | null => {
    const retry = indexer.limited ? ` (retrying in ${indexer.retryInSeconds}s)` : "";
    if (meta.unavailable && !hasData) {
      return `Can't reach the Aptos indexer right now${retry}. That's a temporary read limit, not missing data. It refreshes automatically.`;
    }
    if (meta.stale && hasData) {
      return `Showing cached data${retry || ", the indexer is catching up"}.`;
    }
    return null;
  };

  /** Optimistic rows count too, so a just-placed trade is never "no trades". */
  /**
   * The chart's points. The contract's series stops at the handover, so a
   * handed-over coin's line is continued with the venue's own fills and brought
   * to now at the venue's live price, rather than ending on the last price the
   * contract ever knew.
   */
  const chartSeries: MarketPoint[] = (() => {
    if (!venue || !venueTrades?.rows.length) return series;
    const points = venueTrades.rows
      .map((t) => ({
        time: t.timestamp,
        price: t.price,
        mcap: (t.price / Math.pow(10, coin.quoteDecimals)) * 1_000_000_000,
      }))
      .filter((p) => p.time > 0 && p.price > 0);
    if (!points.length) return series;
    const now = Math.floor(Date.now() / 1000);
    return [...series, ...points, {
      time: now,
      price: venue.price * Math.pow(10, coin.quoteDecimals),
      mcap: venue.price * 1_000_000_000,
    }]
      .sort((a, b) => a.time - b.time)
      .filter((p, i, all) => i === 0 || p.time !== all[i - 1].time);
  })();

  /**
   * The change over the window the reader is looking at, from the same points
   * the chart draws. Nothing else is read: the series is already here, so the
   * badge and the line can never tell two different stories.
   *
   * The window is named by how much of it the points actually cover. The chain
   * keeps only the last hundred fills, so a busy coin's oldest fill can be
   * younger than the selected timeframe; then the label says the real span
   * ("in 3m") instead of claiming a 5m window it cannot see the start of.
   */
  const windowChange = (() => {
    if (chartSeries.length < 2) return null;
    const windowSecs = TIMEFRAME_SECS[timeframe];
    const last = chartSeries[chartSeries.length - 1];
    const cutoff = last.time - windowSecs;
    /**
     * The price that stood when the window opened: the newest point at or
     * before the cutoff. Taking the oldest point of the whole series instead
     * put a "Change (5m)" label on a move measured over every fill the page
     * had — hours, not minutes — so the number and its label disagreed.
     */
    let first: MarketPoint | undefined;
    for (let i = chartSeries.length - 1; i >= 0; i--) {
      if (chartSeries[i].time <= cutoff) {
        first = chartSeries[i];
        break;
      }
    }
    const anchored = first !== undefined;
    // Younger than the window: measure from the coin's first point and name the
    // real span instead of claiming a window it cannot see the start of.
    if (!first) first = chartSeries[0];
    const pct = changePct(first.price, last.price);
    const secs = Math.max(0, last.time - first.time);
    const full = anchored || secs >= windowSecs * 0.9;
    const span =
      secs < 90
        ? `${Math.max(1, Math.round(secs))}s`
        : secs < 3600
          ? `${Math.round(secs / 60)}m`
          : `${(secs / 3600).toFixed(secs < 7200 ? 1 : 0)}h`;
    return {
      pct,
      label: full ? `Change (${timeframe})` : `Change (${span})`,
      note: full
        ? `Price ${timeframe} ago against now, from the coin's own fills. On a curve the price rises and falls with the buys and sells that happened, so this is the coin's own trading, not a market's verdict.`
        : `Price ${span} ago against now: the coin's fills only go back that far. On a curve the price rises and falls with the buys and sells that happened, so this is the coin's own trading, not a market's verdict.`,
    };
  })();


  // One row per fill: the three sources overlap (see `mergeTradeRows`), so a
  // single buy is never listed twice at two different prices.
  const tradeRows = mergeTradeRows(pendingTrades, venueTrades?.rows ?? [], trades);
  const tradesNotice = indexerNotice(tradesMeta, tradeRows.length > 0);
  const holdersNotice = indexerNotice(holdersMeta, (venueHolders ?? holders).length > 0);

  /**
   * The tokens the curve itself still holds: its allocation minus what has been
   * sold. Nobody has bought them, so the holder index carries no row for them
   * and the list used to start at the first buyer. Every launchpad shows this as
   * a row: 100% before the first buy, falling as buyers take tokens out and
   * rising again when they sell back. Read from the coin's own curve state.
   */
  const curveHeld = coin ? Math.max(0, (coin.curveTokens ?? 0) - (coin.currentSupply ?? 0)) : 0;
  /**
   * What buybacks have destroyed, in whole tokens, read from the contract's own
   * log. Supply on screen is the launch supply less this figure: burning takes
   * tokens out of existence, it never touches what a wallet holds.
   */
  const burnedTokens = buybackLog ? buybackLog.tokensTotal / TOKEN_DECIMALS_SCALE : 0;
  /**
   * The vault's own balance of this coin, less whatever stakers have put in:
   * their principal sits in the same account but is theirs, not for sale.
   */
  const vaultCurveHeld =
    vaultHeld === null ? 0 : Math.max(0, vaultHeld - (coin?.totalStaked ?? 0));
  /**
   * Does the chain say the curve's tokens are in that account? True on a coin
   * whose supply was minted up front: the vault holds the whole remainder, plus
   * the pool allocation and any strays, which only make the balance larger.
   * False on a coin created by an older package, where those tokens were never
   * minted and the account holds only what somebody sent it. Two reads answer
   * independently — the account's balance and the curve's own counter — and the
   * row only names an account when both agree the tokens are sitting there.
   */
  const vaultHoldsTheCurve =
    !coin?.migrated && curveHeld > 0 && vaultCurveHeld >= curveHeld;
  /** One address, one row: no second row if the holder index already lists it. */
  const custodyInIndex =
    !!custody && holderRows.some((h) => h.address.toLowerCase() === custody.toLowerCase());
  const curveRow = vaultHoldsTheCurve ? !custodyInIndex : !coin?.migrated && curveHeld > 0;
  /** The account behind the row, when it is a real balance rather than a count. */
  const curveRowAddress = vaultHoldsTheCurve ? custody : null;
  /** One denominator for the Share column: the curve plus every listed wallet,
      so the column adds up instead of reading 100% next to 88%. */
  const heldTotal =
    holderRows.reduce((s, h) => s + h.amount, 0) + (curveRow ? curveHeld : 0) + burnedTokens;
  const shareOf = (amount: number) =>
    heldTotal > 0 ? (amount / heldTotal) * 100 : 0;
  const seriesNotice = indexerNotice(seriesMeta, series.length > 0);

  return (
    <main className="max-w-6xl mx-auto px-6 py-8">
      <div className="flex flex-wrap items-center justify-between gap-4 mb-6">
        <div className="flex items-center gap-4">
          <CoinIcon iconUri={coin.iconUri} symbol={coin.symbol} size={64} />
          <div>
            <h1 className="font-serif text-2xl font-bold text-[var(--text)]">{coin.name}</h1>
            <div className="flex flex-wrap items-center gap-3 text-sm mt-1">
              <span className="data-mono text-[var(--text)]/70">${coin.symbol}</span>
              <span className="text-[var(--text)]/40">/</span>
              {/* The creator's own page: what else they launched and what those
                  coins have paid them. The chip reads as the name it shows, so
                  it is the name that leads there. */}
              <Link
                href={`/creator?address=${coin.creator}`}
                className="rounded hover:opacity-80 transition-opacity"
                title="See everything this wallet has created"
              >
                <Identity
                  address={coin.creator}
                  profile={profiles.get(coin.creator.toLowerCase())}
                  size={22}
                />
              </Link>
              <span className="text-[var(--text)]/40">/</span>
              <span className="text-[var(--text)]/50">{quoteLabel} pair</span>
              {coin.migrated && (
                <span className="px-2 py-0.5 rounded bg-[var(--buy)]/20 text-[var(--buy)] text-xs">Graduated</span>
              )}
              {testNote && (
                <span className="px-2 py-0.5 rounded border border-[var(--border)] text-[var(--text)]/60 text-xs">
                  Test coin
                </span>
              )}
              <span className="flex items-center gap-1.5">
                {coin.website && <SocialLink href={coin.website} kind="website" label="Website" />}
                {coin.twitter && <SocialLink href={coin.twitter} kind="x" label="X" />}
                {coin.telegram && <SocialLink href={coin.telegram} kind="telegram" label="Telegram" />}
              </span>
            </div>
            {testNote && (
              <p className="mt-2 max-w-xl text-[11px] text-[var(--text)]/50">{testNote}</p>
            )}
            {/* Full contract address, with a one-tap copy. */}
            <button
              onClick={copyAddress}
              title="Copy contract address"
              className="mt-2 inline-flex max-w-full items-center gap-2 rounded border border-[var(--border)] bg-[var(--card)] px-2 py-1 data-mono text-[11px] text-[var(--text)]/60 transition-colors hover:border-[var(--text-dim)] hover:text-[var(--text)]"
            >
              <span className="break-all">{coin.address}</span>
              <span className="shrink-0 text-[var(--primary)]">
                {copied ? "Copied" : "Copy"}
              </span>
            </button>
          </div>
        </div>
        <WalletButton />
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mb-6">
        <Stat label="Market cap" value={formatUsd(mcapUsd)} title={mcapNote} />
        {/* The change sits with the market cap because it is the same figure's
            movement: the points behind it are the ones the chart already draws,
            and the window named in the label is the chart's own selection. */}
        {windowChange && (
          <Stat
            label={windowChange.label}
            value={formatChange(windowChange.pct)}
            accent={changeAccent(windowChange.pct)}
            title={windowChange.note}
          />
        )}
        <Stat
          label="Volume"
          value={`${formatNumber(
            coin.volume + (venueTrades?.quoteBase ?? 0) / quoteDecimalsScale
          )}${venueTrades?.capped ? "+" : ""} ${quoteLabel}`}
        />
        <Stat
          label="Trades"
          value={`${formatNumber(coin.tradeCount + (venueTrades?.rows.length ?? 0))}${
            venueTrades?.capped ? "+" : ""
          }`}
        />
      </div>

      {/* Bonding curve progress, with the graduation rule written out under it.
          The threshold is the coin's own on-chain sell-out read and the venue is
          the one recorded for THIS coin, so the sentence says where the money
          goes: the 20% of supply held back at launch, plus everything the curve
          raised. The testnet line is a footnote, and it disappears on mainnet. */}
      {!coin.graduated && (
        <div className="mb-8">
          <div className="mb-2 flex items-center justify-between text-xs">
            <span>Bonding curve progress</span>
            <span className="data-mono">
              {formatNumber(coin.currentSupply)} / {formatNumber(coin.curveTokens)} {coin.symbol}
            </span>
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-[var(--border)]">
            <div
              className="h-full rounded-full bg-[var(--aptos)] transition-all"
              style={{ width: `${coin.bondingProgress}%` }}
            />
          </div>
          <p className="mt-2 text-[11px] text-[var(--text)]/50">
            {selloutQuote !== null
              ? `Sells out at ${new Intl.NumberFormat("en-US", {
                  maximumFractionDigits: 2,
                }).format(selloutQuote)} ${quoteLabel}. `
              : "Sells out when the curve is full. "}
            <GraduationNote
              venue={coinVenue}
              symbol={coin.symbol}
              quote={quoteLabel}
              custody={custody}
            />
          </p>
          {!IS_MAINNET && coinVenue === 0 && (
            <p className="mt-1 text-[10px] text-[var(--text)]/35">
              Testnet note: a coin that keeps its market on Uptop keeps it on
              mainnet too. Only DEX pools wait for mainnet.
            </p>
          )}
        </div>
      )}

      {coin.graduated ? (
        <div className="mb-8">
          <div className="text-xs text-[var(--text)]/60 mb-2">
            <GraduationNote
              venue={coinVenue}
              symbol={coin.symbol}
              quote={quoteLabel}
              custody={custody}
            />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <Stat
              label={venue ? `${quoteLabel} in the DEX pool` : "Pool quote reserve"}
              value={`${formatNumber(poolQuote)} ${quoteLabel}`}
            />
            <Stat
              label={venue ? `${coin.symbol} in the DEX pool` : `Pool ${coin.symbol} reserve`}
              value={`${formatNumber(poolTokens)} ${coin.symbol}`}
            />
            <Stat
              label={venue ? "DEX price" : "Pool price"}
              value={`${priceAt(poolPriceValue)} ${quoteLabel}`}
            />
          </div>
          <p className="mt-2 text-[11px] text-[var(--text)]/50">
            {selloutQuote !== null
              ? `Graduates at ${new Intl.NumberFormat("en-US", {
                  maximumFractionDigits: 2,
                }).format(selloutQuote)} ${quoteLabel}. `
              : "Graduates when the curve sells out. "}
            <GraduationNote
              venue={coinVenue}
              symbol={coin.symbol}
              quote={quoteLabel}
              custody={custody}
            />
          </p>
          {!IS_MAINNET && coinVenue === 0 && (
            <p className="mt-1 text-[10px] text-[var(--text)]/35">
              Testnet note: a coin that keeps its market on Uptop keeps it on
              mainnet too. Only DEX pools wait for mainnet.
            </p>
          )}
        </div>
      ) : null}

      <div className="grid lg:grid-cols-[1fr_340px] gap-8 items-start">
        <div>
          {/* The chart stays put and the tables live in tabs underneath, so the
              column fills instead of leaving a gap beside the taller right
              rail. */}
          <div className="panel-warm rounded-lg p-5">
            <div className="flex items-center justify-between gap-3 mb-4">
              <span
                className="text-[10px] uppercase tracking-wider text-[var(--text)]/40"
                title={mcapNote}
              >
                Market cap
              </span>
              <div className="flex items-center gap-1">
                {TIMEFRAMES.map((tf) => (
                  <button
                    key={tf}
                    onClick={() => setTimeframe(tf)}
                    className={`px-3 py-2 text-xs rounded-lg whitespace-nowrap transition-all ${
                      timeframe === tf
                        ? "bg-[var(--text)] text-[var(--bg)] font-medium"
                        : "bg-[var(--card-hover)] text-[var(--text-muted)] hover:text-[var(--text)]"
                    }`}
                  >
                    {tf}
                  </button>
                ))}
                {/* The row that sets the spacing also says which clock the axis
                    below it is on, so nobody has to guess whether 16:25 is
                    their own time. */}
                <span className="ml-1 text-[10px] uppercase tracking-wider text-[var(--text)]/40">
                  UTC
                </span>
              </div>
            </div>
            {chartSeries.length > 0 ? (
              <>
                {seriesNotice && (
                  <p className="mb-2 text-[11px] text-[var(--text)]/50">{seriesNotice}</p>
                )}
                <TradingChart
                  data={chartSeries.map((p) => ({
                    time: p.time,
                    value: marketCapUsd(coin.quote, p.mcap, aptUsd),
                  }))}
                  height={300}
                  // Fitted only when the coin or the timeframe changes, so a
                  // background refresh leaves the reader's zoom alone.
                  resetKey={`${address ?? ""}:${timeframe}`}
                />
              </>
            ) : (
              <div className="h-[280px] flex items-center justify-center text-center px-6">
                <p className="text-sm text-[var(--text)]/50">
                  {seriesNotice ?? "No trades yet"}
                </p>
              </div>
            )}
          </div>

          <div className="flex gap-1 mt-6 mb-4 border-b border-[var(--border)]">
            {(["trades", "holders", "chat", "info"] as Tab[]).map((t) => (
              <button key={t} onClick={() => setTab(t)}
                className={`px-4 py-2 text-sm font-medium capitalize transition-colors ${
                  tab === t ? "text-[var(--primary)] border-b-2 border-[var(--primary)]"
                  : "text-[var(--text)]/60 hover:text-[var(--text)]"
                }`}>
                {t}
              </button>
            ))}
            {syncing && (
              <span className="ml-auto self-center pb-2 text-[11px] text-[var(--text)]/50">
                Syncing on-chain…
              </span>
            )}
          </div>

          <div className="panel-warm rounded-lg p-5 min-h-[300px]">
            {tab === "trades" && (
              <div>
                {tradeRows.length === 0 ? (
                  tradesNotice ? (
                    <p className="text-sm text-[var(--text)]/60">{tradesNotice}</p>
                  ) : (
                    <p className="text-sm text-[var(--text)]/50">No trades yet.</p>
                  )
                ) : (
                  <>
                    {tradesNotice && (
                      <p className="mb-2 text-[11px] text-[var(--text)]/50">{tradesNotice}</p>
                    )}
                    <div className="trade-head grid grid-cols-5 text-[10px] uppercase tracking-wider text-[var(--text)]/40 pb-2 border-b border-[var(--border)]">
                      <span>Side</span>
                      <span>Trader</span>
                      <span className="text-center">Amount</span>
                      <span className="text-center">Price</span>
                      <span className="text-center">Age</span>
                    </div>
                    <div className="divide-y divide-[var(--border)]/60">
                      {tradeRows.slice(0, 25).map((t) => (
                        <div key={t.id} className="trade-row grid grid-cols-5 text-xs data-mono items-center py-2">
                          <span className={`flex items-center gap-1.5 ${t.type === "buy" ? "text-[var(--buy)]" : "text-[var(--sell)]"} ${t.pending ? "opacity-70" : ""}`}>
                            {t.type.toUpperCase()}
                            {t.pending && (
                              <span className="rounded-sm bg-[var(--text)]/10 px-1 text-[9px] uppercase tracking-wide text-[var(--text)]/60">
                                pending
                              </span>
                            )}
                          </span>
                          <Identity
                            address={t.trader}
                            profile={profiles.get(t.trader.toLowerCase())}
                            size={18}
                          />
                          <span className="text-center text-[var(--text)]/70">
                            {formatNumber(t.amount / 1_000_000)} {coin.symbol}
                          </span>
                          <span className="text-center whitespace-nowrap text-[var(--text)]/70">
                            {t.pending
                              ? "-"
                              : `${priceAt(pricePerToken(t.price, coin.quoteDecimals))} ${quoteLabel}`}
                          </span>
                          <span className="text-center text-[var(--text)]/50">
                            {timeAgo(t.timestamp)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}

            {tab === "holders" && (
              <div>
                {holderRows.length === 0 && !curveRow ? (
                  holdersNotice ? (
                    <p className="text-sm text-[var(--text)]/60">{holdersNotice}</p>
                  ) : (
                    <p className="text-sm text-[var(--text)]/50">No holders indexed yet.</p>
                  )
                ) : (
                  <>
                    {holdersNotice && (
                      <p className="mb-2 text-[11px] text-[var(--text)]/50">{holdersNotice}</p>
                    )}
                    <div className="holder-head grid grid-cols-4 text-[10px] uppercase tracking-wider text-[var(--text)]/40 pb-2 border-b border-[var(--border)]">
                      <span>#</span>
                      <span>Holder</span>
                      <span className="text-right">Balance</span>
                      <span className="text-right">Share</span>
                    </div>
                    <div className="divide-y divide-[var(--border)]/60">
                      {curveRow && (
                        <div className="holder-row grid grid-cols-4 text-xs data-mono items-center py-2">
                          <span className="text-[var(--text)]/40">1</span>
                          {curveRowAddress ? (
                            /* The curve's tokens are a real balance in the custody
                               account, so the row names that account and links to it,
                               the way every other holder row does. */
                            <div className="flex min-w-0 items-center gap-1.5">
                              <Identity
                                address={curveRowAddress}
                                profile={profiles.get(curveRowAddress.toLowerCase())}
                                size={18}
                              />
                              <a
                                href={explorerAccountUrl(curveRowAddress)}
                                target="_blank"
                                rel="noreferrer"
                                title="Open the curve's own account in the explorer"
                                className="shrink-0 text-[10px] text-[var(--text)]/40 hover:text-[var(--text)]/70"
                              >
                                Bonding curve
                              </a>
                            </div>
                          ) : (
                            <span className="min-w-0 truncate text-[var(--text)]">Bonding curve</span>
                          )}
                          <span className="text-right text-[var(--text)]/70">
                            {formatNumber(curveHeld)} {coin.symbol}
                          </span>
                          <span className="text-right text-[var(--text)]/50">
                            {shareOf(curveHeld).toFixed(2)}%
                          </span>
                        </div>
                      )}
                      {holderRows.slice(0, 50).map((h, i) => (
                        <div key={h.address} className="holder-row grid grid-cols-4 text-xs data-mono items-center py-2">
                          <span className="text-[var(--text)]/40">{i + 1 + (curveRow ? 1 : 0)}</span>
                          <Identity
                            address={h.address}
                            profile={profiles.get(h.address.toLowerCase())}
                            size={18}
                          />
                          <span className="text-right text-[var(--text)]/70">
                            {formatNumber(h.amount)} {coin.symbol}
                          </span>
                          <span className="text-right text-[var(--text)]/50">
                            {shareOf(h.amount).toFixed(2)}%
                          </span>
                        </div>
                      ))}
                      {/* Burned tokens have no wallet behind them, so this row
                          is not a holder: it is the total the buyback destroyed,
                          kept on the same table so the numbers reconcile. */}
                      {burnedTokens > 0 && (
                        <div className="holder-row grid grid-cols-4 text-xs data-mono items-center py-2">
                          <span className="text-[var(--text)]/40">—</span>
                          <span className="flex items-center gap-1.5 text-[var(--text)]/70" title="Tokens destroyed by buyback and burn. No wallet holds them.">
                            <span aria-hidden>🔥</span> Burned
                          </span>
                          <span className="text-right text-[var(--text)]/70">
                            {formatNumber(burnedTokens)} {coin.symbol}
                          </span>
                          <span className="text-right text-[var(--text)]/50">
                            {shareOf(burnedTokens).toFixed(2)}%
                          </span>
                        </div>
                      )}
                    </div>
                    <p className="text-[11px] text-[var(--text)]/40 pt-3">
                      {curveRow &&
                        (curveRowAddress
                          ? "The first row is the curve's own account: tokens nobody has bought yet. It shrinks as buyers take them and grows when holders sell back. "
                          : "The first row is the curve itself: tokens nobody has bought yet. It shrinks as buyers take them and grows when holders sell back. ")}
                      {venueHolders
                        ? "The DEX pair has its own row. That is liquidity, not a holder. "
                        : "Staked tokens sit in the staking pool row. "}
                      {burnedTokens > 0 ? "The burned row is what buybacks destroyed." : ""}
                    </p>
                  </>
                )}
              </div>
            )}

            {tab === "chat" && (
              <div className="flex flex-col h-[380px]">
                <div className="flex-1 overflow-y-auto space-y-3 mb-4">
                  {messages.length === 0 ? (
                    <p className="text-center text-sm text-[var(--text)]/50 py-10">
                      No messages yet. Say something on-chain.
                    </p>
                  ) : (
                    messages.map((m, i) => (
                      <div key={i} className="bg-[var(--card)] rounded-lg p-3">
                        <div className="flex justify-between items-start mb-1">
                          <Identity
                            address={m.sender}
                            profile={profiles.get(m.sender.toLowerCase())}
                            size={18}
                          />
                          <span className="text-[10px] text-[var(--text)]/40">{timeAgo(m.timestamp)}</span>
                        </div>
                        <p className="text-sm text-[var(--text)] break-words">{m.content}</p>
                      </div>
                    ))
                  )}
                </div>
                <div className="flex gap-2">
                  <input value={chatText} onChange={(e) => setChatText(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && doChat()}
                    disabled={!connected} maxLength={280}
                    placeholder={connected ? "Type a message…" : "Connect wallet to chat"}
                    className="input-warm flex-1" />
                  <button onClick={doChat} disabled={!connected || !chatText.trim() || pending !== ""}
                    className="btn-primary disabled:opacity-40">
                    Send
                  </button>
                </div>
              </div>
            )}

            {tab === "info" && (
              <div className="space-y-5">
                <Field label="Description" value={coin.description || "-"} />
                <Field
                  label="Creator"
                  value={coin.creator}
                  mono
                  href={`/creator?address=${coin.creator}`}
                />
                <Field label="Created" value={timeAgo(coin.createdAt)} />
                <Field
                  label="Sold"
                  value={`${formatNumber(coin.currentSupply)} ${coin.symbol}`}
                />
                <Field label="Raised" value={`${coin.aptRaised.toFixed(4)} ${quoteLabel}`} />
                <Field label="Quote asset" value={`${quoteLabel} / ${coin.quoteMeta === "0xa" ? "APT (0xa)" : coin.quoteMeta}`} mono />
                <Field label="Trade fee" value={feeEquation} />
                {inFirstWindow && (
                  <Field
                    label="Buy fee right now"
                    value={`${formatBps(buyFeeNowBps)} while the coin is ${ageSecs}s old (the coin's ${formatBps(feeBps)} plus the anti-snipe surcharge).`}
                  />
                )}
                {!coin.graduated && (
                  <Field
                    label="Buy fee while new"
                    value={`the coin's own ${formatBps(feeBps)} plus the anti-snipe surcharge: ${formatBps(totalBuyBps(feeBps, 0))} at 0s, ${formatBps(totalBuyBps(feeBps, 1))} at 1s, ${formatBps(totalBuyBps(feeBps, 2))} at 2s, then ${formatBps(feeBps)} from 3s on. Buys only; sells never carry the surcharge.`}
                  />
                )}
                <Field
                  label="Creator earnings"
                  value={
                    feeDest?.mode === 0
                      ? `${formatBps(destinationFeeBps)} of every trade, paid in ${quoteLabel}`
                      : `None. This coin routes its ${formatBps(destinationFeeBps)} to ${destLabel}`
                  }
                />
                <Field
                  label="Staked"
                  value={`${formatNumber(coin.totalStaked)} ${coin.symbol}${
                    coin.rewardsLive ? "" : ", no stakers yet"
                  }`}
                />
                {/* Only older coins can have any of this: a coin launched with
                    the holder pot keeps its pre-stake fees for its stakers, so
                    nothing is sent to the platform and this row stays hidden. */}
                {!coin.rewardsLive && coin.divertedToPlatform > 0 && (
                  <Field
                    label="Holder fees sent to the platform"
                    value={`${coin.divertedToPlatform.toFixed(6)} ${quoteLabel}, from before the pot existed`}
                  />
                )}
                <Field label="Rewards paid to stakers" value={`${coin.totalRewarded.toFixed(6)} ${quoteLabel}`} />
                <a href={`https://explorer.aptoslabs.com/fungible_asset/${coin.address}?network=${EXPLORER_NETWORK}`}
                  target="_blank" rel="noopener noreferrer"
                  className="inline-block text-sm text-[var(--primary)] hover:underline">
                  View asset in explorer ↗
                </a>
              </div>
            )}
          </div>
        </div>

        <aside className="lg:sticky lg:top-24 space-y-4">
          <div className="panel-warm rounded-lg p-5">
            <div className="flex gap-2 mb-4">
              <button onClick={() => setSide("buy")}
                className={`flex-1 py-2 rounded-lg text-sm font-medium transition-colors ${
                  side === "buy" ? "bg-[var(--buy)] text-white" : "bg-[var(--border)] text-[var(--text)]/60"
                }`}>
                Buy
              </button>
              <button onClick={() => setSide("sell")}
                className={`flex-1 py-2 rounded-lg text-sm font-medium transition-colors ${
                  side === "sell" ? "bg-[var(--sell)] text-white" : "bg-[var(--border)] text-[var(--text)]/60"
                }`}>
                Sell
              </button>
            </div>

            <label className="block text-xs text-[var(--text)]/60 mb-1">
              {side === "buy" ? `Amount (${quoteLabel})` : `Amount (${coin.symbol})`}
            </label>
            <input type="number" value={amount} onChange={(e) => setAmount(e.target.value)}
              placeholder="0.0" className="input-warm w-full data-mono mb-3" />

            {feeDest?.mode === 1 && (
              <div className="mb-4 h-[3.5rem]">
                {/* On by default: a buy whose tokens sit in the wallet is not a
                    staker when its own fee is booked. */}
                {side === "buy" && !venue && (
                  <label className="flex items-start gap-2 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={stakeBuy}
                      onChange={(e) => setStakeBuy(e.target.checked)}
                      className="mt-0.5 accent-[var(--aptos)]"
                    />
                    <span className="text-[11px] leading-snug">
                      <span className="font-medium text-[var(--text)]">Buy &amp; Stake</span>
                      <span className="block text-[var(--text)]/55">
                        Your buy is staked so you can earn this coin&apos;s trading fees.
                        Unstake any time.
                      </span>
                    </span>
                  </label>
                )}
                {side === "sell" && position.staked > 0 && (
                  <p className="text-[11px] leading-snug text-[var(--text)]/55">
                    {formatAmount(position.staked, 4)} {coin.symbol} is staked. Unstake it
                    in the staking panel below before selling it.
                  </p>
                )}
              </div>
            )}

            {/* Size the order from the wallet balance: quote when buying,
                tokens when selling. 100% is labelled Max. */}
            <div className="mb-4">
              <div className="flex gap-2">
                {[10, 25, 75, 100].map((pct) => (
                  <button
                    key={pct}
                    onClick={() => pickPct(pct)}
                    disabled={!connected || spendable <= 0 || !!pctBlocked}
                    className="flex-1 py-1.5 text-xs bg-[var(--border)] rounded-sm text-[var(--text)]/70 transition-colors hover:bg-[var(--card-hover)] hover:text-[var(--text)] disabled:opacity-40"
                  >
                    {pct === 100 ? "Max" : `${pct}%`}
                  </button>
                ))}
              </div>
              <div className="flex justify-between gap-2 mt-2 text-[11px] text-[var(--text)]/50">
                <span>
                  {!connected
                    ? "Connect a wallet to size the order"
                    : balanceReading && spendable <= 0
                      ? "Reading balance…"
                      : `Balance ${formatNumber(spendable)} ${spendSymbol}`}
                </span>
                {side === "buy" && minBuy > 0 && (
                  <span>Min {minBuy.toPrecision(4)} {quoteLabel}</span>
                )}
              </div>
              {/* One line, fixed height, and the same words until the balance
                  itself changes: nothing here can blink while a % button is
                  pressed. */}
              <p className="mt-2 h-[16px] overflow-hidden text-ellipsis whitespace-nowrap text-[11px] text-[var(--text)]/60">
                {pctBlocked}
              </p>
            </div>

            {/* Slippage tolerance. Reuses the existing control styling: the %
                row's compact pills with the timeframe pills' selected state. */}
            <div className="mb-4">
              <div className="text-[11px] text-[var(--text)]/50 mb-1">
                Slippage tolerance
              </div>
              <div className="flex gap-2">
                {SLIPPAGE_CHOICES.map((s) => (
                  <button
                    key={s}
                    onClick={() => setSlippage(s)}
                    className={`flex-1 py-1.5 text-xs rounded-sm transition-colors ${
                      slippage === s
                        ? "bg-[var(--text)] text-[var(--bg)] font-medium"
                        : "bg-[var(--border)] text-[var(--text)]/70 hover:bg-[var(--card-hover)] hover:text-[var(--text)]"
                    }`}
                  >
                    {s}%
                  </button>
                ))}
              </div>
            </div>

            {/* Live fill preview, read from the contract. Every row is always
                present, filled or not: the block keeps one height while the size
                changes, so the action button below stays under the pointer. */}
            <div className="mb-4 rounded-sm border border-[var(--border)] bg-[var(--card)] px-3 py-2">
              <div className="flex justify-between text-sm">
                <span className="text-[var(--text)]/60">You receive</span>
                <span className="data-mono text-[var(--text)]">
                  {estimate ? `≈ ${formatNumber(estimate.out)} ${outLabel}` : "-"}
                </span>
              </div>
              <div className="flex justify-between text-sm mt-1">
                <span className="text-[var(--text)]/60">Min received</span>
                <span className="data-mono text-[var(--text)]">
                  {minReceived !== null ? `${formatNumber(minReceived)} ${outLabel}` : "-"}
                </span>
              </div>
              <div className="flex justify-between text-[11px] text-[var(--text)]/50 mt-1">
                <span>Fee</span>
                <span className="data-mono">
                  {estimate
                    ? `${formatNumber(estimate.fee)} ${
                        venue && side === "sell" ? quoteLabel : spendSymbol
                      }`
                    : "-"}
                </span>
              </div>
              {coin.graduated && (
                <p className="mt-1 text-[10px] text-[var(--text)]/40">
                  {venue
                    ? "Quoted against the DEX's own pair."
                    : "Quoted against the pool on Uptop."}
                </p>
              )}
            </div>


            {/* The button's own state never depends on the quote: a click sets
                the amount one render before the debounce marks a read in flight,
                so any quote-driven dim would blink on the very frame of the
                click. A trade without a matching quote is refused by doTrade
                instead, which puts one line under the button and signs nothing. */}
            <button onClick={doTrade}
              disabled={!connected || !!networkBlock || !amount || pending !== "" || isLoading}
              className="btn-primary w-full py-3 disabled:opacity-40">
              {!connected ? "Connect wallet"
                : networkBlock ? "Wrong network"
                // Only the trade itself may say "Confirming…". `isLoading` from
                // the wallet hook is true for ANY transaction - a claim, a
                // stake, a buyback - and reading it here put "Confirming…" on
                // the Buy button when the user had pressed Claim.
                : pending === "trade" ? "Confirming…"
                : `${side === "buy" ? "Buy" : "Sell"} ${coin.symbol}`}
            </button>

            {/* Petra can hide a transaction until its block is final, which is
                the whole defence against a bot reading this trade and trading
                against it. It is the wallet's switch, not ours, so the line
                points at it rather than promising it happens. */}
            <p className="mt-2 text-[11px] text-[var(--text)]/40">
              In Petra you can turn on transaction encryption at the sign step, which keeps
              this trade hidden until it lands.
            </p>

            {networkBlock && (
              <p className="mt-2 text-[11px] leading-snug text-yellow-500/90">{networkBlock}</p>
            )}

            {coin.graduated && (
              <p className="mt-2 text-[11px] text-[var(--text)]/50">
                {venue
                  ? "The curve sold out and the liquidity was moved to a public DEX. Trading here routes through Uptop, which charges this coin's own fee as shown above. Swapping directly on that DEX is also possible and pays Uptop nothing."
                  : "The curve sold out, so this coin trades against a pool held on Uptop. Buying and selling both continue in the pool."}
              </p>
            )}

            <ActionStatus
              show={msgWhere === "trade"}
              msg={msg}
              error={error}
              txHash={txHash}
            />
          </div>

          {/* Fees and rewards: the coin's own fee, where its share goes, and the
              action each destination offers. Mode 0 pays the creator, mode 1 pays
              stakers (you must stake to receive it), mode 2 waits in a buyback
              reserve anyone can spend. Every figure is already in this page's
              state or read from position_info and fee_destination. */}
          <div className="panel-warm rounded-lg p-5">
            <h3 className="text-sm font-medium text-[var(--text)] mb-3">
              Fees and rewards
            </h3>
            <div className="space-y-2 text-sm">
              <div className="flex justify-between gap-3">
                <span className="text-[var(--text)]/60">Fee goes to</span>
                <span className="text-[var(--text)]">{destLabel}</span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-[var(--text)]/60">Coin trade fee</span>
                <span className="data-mono text-[var(--text)]">{formatBps(feeBps)}</span>
              </div>
            </div>

            {/* A handed-over coin trades on the DEX now, and the DEX charges its
                own fee. Without this line the panel above reads as if a trade
                still paid the coin's fee and kept accruing to its creator. */}
            {venue && (
              <p className="mt-3 border-t border-[var(--border)]/60 pt-3 text-[11px] leading-snug text-[var(--text)]/50">
                Trades run on the DEX now, and the DEX charges its own fee. None of
                it goes to this coin or to its creator, so nothing new accrues
                here and the numbers below are what the coin collected before the
                handover.
              </p>
            )}

            {feeDest?.mode === 0 ? (
              <div className="mt-3 border-t border-[var(--border)]/60 pt-3">
                <div className="flex justify-between gap-3 text-sm">
                  <span className="text-[var(--text)]/60">Creator fees accrued</span>
                  <span className="data-mono text-[var(--text)]">
                    {(coin.creatorFees ?? 0).toFixed(6)} {quoteLabel}
                  </span>
                </div>
                {isCreator ? (
                  <>
                    <button
                      onClick={doClaim}
                      disabled={!canClaimCreator}
                      className={`w-full py-2 mt-3 ${
                        creatorFeesWaiting
                          ? `btn-buy claimable ${pending === "" ? "" : "opacity-60"}`
                          : "btn-secondary disabled:opacity-40"
                      }`}
                    >
                      {pending === "claimFees"
                        ? "Claiming…"
                        : creatorFeesWaiting
                          ? `Claim ${(coin.creatorFees ?? 0).toFixed(6)} ${quoteLabel}`
                          : "Claim"}
                    </button>
                    {networkBlock && (
                      <p className="mt-2 text-[11px] leading-snug text-yellow-500/90">{networkBlock}</p>
                    )}
                    <p className="mt-2 text-[11px] leading-snug text-[var(--text)]/50">
                      You are the creator, so the coin&apos;s {formatBps(destinationFeeBps)} accrues to you
                      and only you can claim it. Paid in {quoteLabel}; nothing is converted.
                    </p>
                  </>
                ) : (
                  <p className="mt-3 text-[11px] leading-snug text-[var(--text)]/50">
                    This coin&apos;s {formatBps(destinationFeeBps)} goes to the creator, so only{" "}
                    <span className="data-mono">{formatAddress(coin.creator)}</span> can claim it.
                  </p>
                )}
              </div>
            ) : feeDest?.mode === 2 ? (
              <div className="mt-3 border-t border-[var(--border)]/60 pt-3">
                <div className="flex justify-between gap-3 text-sm">
                  <span className="text-[var(--text)]/60">Waiting in the buyback reserve</span>
                  <span className="data-mono text-[var(--text)]">
                    {((feeDest?.buyback ?? 0) / Math.pow(10, coin.quoteDecimals)).toFixed(6)} {quoteLabel}
                  </span>
                </div>
                {/* The coin's buyback history, from the contract, so everyone
                    who opens this coin sees the same figures. Absent when the
                    read failed: a burn nobody can check is not shown at all. */}
                {buybackLog && (
                  <div className="mt-1.5 space-y-0.5 text-[11px] leading-snug text-[var(--text)]/55">
                    <div>
                      Burned so far:{" "}
                      <span className="data-mono">
                        {(buybackLog.tokensTotal / TOKEN_DECIMALS_SCALE).toLocaleString("en-US", {
                          maximumFractionDigits: 6,
                        })}{" "}
                        {coin.symbol}
                      </span>{" "}
                      over {buybackLog.runs} {buybackLog.runs === 1 ? "run" : "runs"}.
                    </div>
                    <div>
                      Last run:{" "}
                      <span className="data-mono">
                        {(buybackLog.lastQuote / Math.pow(10, coin.quoteDecimals)).toFixed(6)}{" "}
                        {quoteLabel}
                      </span>{" "}
                      bought{" "}
                      <span className="data-mono">
                        {(buybackLog.lastTokens / TOKEN_DECIMALS_SCALE).toLocaleString("en-US", {
                          maximumFractionDigits: 6,
                        })}{" "}
                        {coin.symbol}
                      </span>
                      , {coin.graduated ? "burned, taken from the pool" : "burned, taken off the curve"} on{" "}
                      {formatUtcStamp(buybackLog.lastAt)}.{" "}
                      {buybackTx && (
                        <a
                          href={explorerUrl("txn", buybackTx)}
                          target="_blank"
                          rel="noreferrer"
                          className="underline decoration-dotted underline-offset-2 hover:text-[var(--text)]"
                        >
                          Check on explorer
                        </a>
                      )}
                    </div>
                  </div>
                )}
                {/* A reserve of zero has nothing to burn, and the chain would
                    only charge gas to return early. It used to be pressable and
                    signable in that state. */}
                <button
                  onClick={doBuyback}
                  disabled={!canBuyback}
                  className={`w-full py-2 mt-3 ${
                    buybackWaiting
                      ? `btn-buy claimable ${pending === "" ? "" : "opacity-60"}`
                      : "btn-secondary disabled:opacity-40"
                  }`}
                >
                  {pending === "buyback" ? "Running…" : "Run buyback"}
                </button>
                {networkBlock && (
                  <p className="mt-2 text-[11px] leading-snug text-yellow-500/90">{networkBlock}</p>
                )}
                <p className="mt-2 text-[11px] leading-snug text-[var(--text)]/50">
                  Anyone can run the buyback. It spends the reserve buying the coin{" "}
                  {coin.graduated ? "from the pool" : "off its own curve"}, then removes those
                  tokens from supply for good, so the price rises. You pay only gas.
                </p>
              </div>
            ) : feeDest?.mode === 1 ? (
              <div className="mt-3 border-t border-[var(--border)]/60 pt-3 space-y-2 text-sm">
                {!stream?.live && (
                  <p className="text-[11px] leading-snug text-[var(--text)]/50">
                    Holder fees stream to stakers over an hour. The stream only runs once at
                    least {formatNumber(stream?.minStakeTokens ?? 1_000_000)} {coin.symbol} is
                    staked in total; below that the share goes to the platform, so staking late
                    cannot collect fees charged before you arrived.
                  </p>
                )}
                {stream?.live && (
                  <p className="text-[11px] leading-snug text-[var(--text)]/50">
                    Holder fees stream to stakers over an hour, in proportion to how long each
                    stake was held. Staking one second before a big trade earns one second of
                    that fee, not a share of it.
                  </p>
                )}
                <div className="flex justify-between gap-3">
                  <span className="text-[var(--text)]/60">Paid out to stakers so far</span>
                  <span className="data-mono text-[var(--text)]">
                    {(stream?.paid ?? coin.totalRewarded).toFixed(6)} {quoteLabel}
                  </span>
                </div>
                {stream?.live && stream.minutesLeft > 0 && (
                  <div className="flex justify-between gap-3">
                    <span className="text-[var(--text)]/60">Still streaming</span>
                    <span className="data-mono text-[var(--text)]">
                      {stream.pool.toFixed(6)} {quoteLabel}{" "}
                      <span className="text-[var(--text)]/50">
                        (about {stream.minutesLeft}m left)
                      </span>
                    </span>
                  </div>
                )}
                <div className="flex justify-between gap-3">
                  <span className="text-[var(--text)]/60">You hold</span>
                  <span className="data-mono text-[var(--text)]">
                    {formatNumber(tokenBalance)} {coin.symbol}
                  </span>
                </div>
                <div className="flex justify-between gap-3">
                  <span className="text-[var(--text)]/60">Your stake</span>
                  <span className="data-mono text-[var(--text)]">
                    {formatNumber(position.staked)} {coin.symbol}
                  </span>
                </div>
                <div className="flex justify-between gap-3">
                  <span className="text-[var(--text)]/60">Your claimable reward</span>
                  <span
                    className="data-mono"
                    style={{ color: position.pending > 0 ? "var(--buy)" : undefined }}
                  >
                    {position.pending.toFixed(6)} {quoteLabel}
                  </span>
                </div>
                {/* One amount, sized by a slider or a percentage. What the
                    percentage is OF depends on the chosen side: your holding
                    when staking, your stake when taking it back. */}
                <div className="flex gap-1 pt-1" role="group" aria-label="Stake or unstake">
                  {(["stake", "unstake"] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => {
                        setStakeMode(m);
                        setStakeAmount("");
                      }}
                      disabled={m === "unstake" && position.staked <= 0}
                      className={`flex-1 rounded-lg px-3 py-1.5 text-xs transition-colors disabled:opacity-40 ${
                        stakeMode === m
                          ? "bg-[var(--text)] text-[var(--bg)] font-medium"
                          : "bg-[var(--card-hover)] text-[var(--text-muted)] hover:text-[var(--text)]"
                      }`}
                    >
                      {m === "stake" ? "Stake" : "Unstake"}
                    </button>
                  ))}
                </div>

                <input
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={stakePct}
                  onChange={(e) => setStakeAmount(stakeAmountForPct(Number(e.target.value)))}
                  disabled={!connected || stakeBasis <= 0}
                  className="w-full accent-[var(--primary)] disabled:opacity-40"
                  aria-label={`Percentage of your ${
                    stakeMode === "stake" ? "holding" : "stake"
                  } to ${stakeMode}`}
                />

                {/* The slider is the only size control: it says how much, and
                    the line under it reads the figure back. */}
                <p className="text-[11px] text-[var(--text)]/40">
                  {stakeAmount && Number(stakeAmount) > 0
                    ? `${formatNumber(Number(stakeAmount))} ${coin.symbol} (${stakePct}% of your ${
                        stakeMode === "stake" ? "holding" : "stake"
                      })`
                    : `${
                        stakeMode === "stake" ? "You can stake up to" : "You can take back"
                      } ${formatNumber(stakeBasis)} ${coin.symbol}`}
                </p>

                <button
                  onClick={stakeMode === "stake" ? doStake : doUnstake}
                  disabled={!connected || pending !== "" || !!networkBlock || !stakeAmount || stakeBasis <= 0}
                  className="btn-secondary w-full py-2 disabled:opacity-40"
                >
                  {stakeMode === "stake" ? "Stake" : "Unstake"}
                </button>

                <button
                  onClick={doClaimRewards}
                  disabled={!canClaimRewards}
                  className={`w-full py-2 ${
                    rewardsWaiting
                      ? `btn-buy claimable ${pending === "" ? "" : "opacity-60"}`
                      : "btn-secondary disabled:opacity-40"
                  }`}
                >
                  {pending === "claimRewards"
                    ? "Claiming…"
                    : rewardsWaiting
                      ? `Claim ${position.pending.toFixed(6)} ${quoteLabel}`
                      : "Claim rewards"}
                </button>
                {networkBlock && (
                  <p className="text-[11px] leading-snug text-yellow-500/90">{networkBlock}</p>
                )}
                <div className="rounded-lg bg-[var(--card)] p-3 space-y-1.5 text-[11px] leading-relaxed text-[var(--text)]/55">
                  <p>
                    Every trade pays the {formatBps(destinationFeeBps)} holder share into a
                    stream. The stream runs for an hour and shares it out by how much each
                    wallet has staked and how long it stayed staked, paid in {quoteLabel}.
                  </p>
                  <p>
                    Nothing is locked. Stake and unstake whenever you like, and a stake that
                    leaves early keeps whatever its share of the stream had already paid.
                  </p>
                  <p>
                    The stream only runs once at least{" "}
                    {formatNumber(stream?.minStakeTokens ?? 1_000_000)} {coin.symbol} is staked
                    in total. Fees charged before that go to the platform, so staking late
                    cannot collect them.
                  </p>
                </div>
              </div>
            ) : (
              <p className="mt-3 text-[11px] leading-snug text-[var(--text)]/50">
                Reading where this coin&apos;s fee goes from the chain.
              </p>
            )}

            <ActionStatus
              show={msgWhere === "fees" || msgWhere === "stake"}
              msg={msg}
              error={error}
              txHash={txHash}
            />
          </div>

          {/* Transparency: the address, where it lives, what is and is not built
              yet, and one honest risk line. The sell-out figure is the coin's
              own on-chain read, never a hardcoded threshold. */}
          <div className="panel-warm rounded-lg p-5">
            <h3 className="text-sm font-medium text-[var(--text)] mb-3">Transparency</h3>
            <div className="space-y-3">
              <div>
                <div className="text-xs text-[var(--text)]/50 mb-1">Contract address</div>
                <button
                  onClick={copyAddress}
                  title="Copy contract address"
                  className="inline-flex max-w-full items-center gap-2 rounded border border-[var(--border)] bg-[var(--card)] px-2 py-1 data-mono text-[11px] text-[var(--text)]/60 transition-colors hover:border-[var(--text-dim)] hover:text-[var(--text)]"
                >
                  <span className="break-all">{coin.address}</span>
                  <span className="shrink-0 text-[var(--primary)]">
                    {copied ? "Copied" : "Copy"}
                  </span>
                </button>
                <a
                  href={explorerAssetUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-1 block text-[11px] text-[var(--primary)] hover:underline"
                >
                  View on Aptos explorer ↗
                </a>
              </div>

              <div>
                <div className="text-xs text-[var(--text)]/50 mb-1">
                  {coin.graduated ? "Graduated" : "Selling out"}
                </div>
                <p className="text-[11px] leading-snug text-[var(--text)]/70">
                  {coin.graduated
                    ? (
                        <>
                          The curve sold out and the coin graduated.{" "}
                          <GraduationNote
                            venue={coinVenue}
                            symbol={coin.symbol}
                            quote={quoteLabel}
                            custody={custody}
                          />
                        </>
                      )
                    : (
                        <>
                          The curve is {formatNumber(coin.bondingProgress)}% sold.{" "}
                          {selloutQuote !== null
                            ? `It sells out once it has raised ${new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(selloutQuote)} ${quoteLabel}. `
                            : ""}
                          <GraduationNote
                            venue={coinVenue}
                            symbol={coin.symbol}
                            quote={quoteLabel}
                            custody={custody}
                          />
                        </>
                      )}
                </p>
              </div>

              <div>
                <div className="text-xs text-[var(--text)]/50 mb-1">Risk</div>
                <p className="text-[11px] leading-snug text-yellow-500/90">
                  {IS_MAINNET
                    ? "Not audited. Do not trade more than you can afford to lose."
                    : "Aptos testnet only, not audited, do not use real funds."}
                </p>
              </div>
            </div>
          </div>

        </aside>
      </div>
    </main>
  );
}

/**
 * The outcome of an action, next to the button that ran it.
 *
 * This used to render only in the trade panel, so a buyback started from the
 * fees panel reported itself a screen above the button and read as nothing
 * having happened. Each panel now shows its own action's result, with the
 * transaction hash, because a claim that cannot be checked on chain is a claim
 * the user has to take on trust.
 */
function ActionStatus({
  show,
  msg,
  error,
  txHash,
}: {
  show: boolean;
  msg: string;
  error: string | null;
  txHash: string;
}) {
  const text = msg || error;
  if (!show || !text) return null;
  return (
    <p
      className={`mt-3 text-xs break-words ${
        error ? "text-red-400" : "text-[var(--text)]/70"
      }`}
    >
      {text}
      {txHash && !error && (
        <>
          {" "}
          <a
            href={explorerUrl("txn", txHash)}
            target="_blank"
            rel="noreferrer"
            className="underline decoration-dotted underline-offset-2 hover:text-[var(--text)]"
          >
            Check on explorer
          </a>
        </>
      )}
    </p>
  );
}

/**
 * What a buyback actually did.
 *
 * Everything here is the chain's own figure: the quote spent and the tokens
 * taken out come from the contract's `BuybackExecuted` event, and the reserve
 * before and after come from the contract's own `fee_destination`. A buyback
 * that could not buy a whole token spent nothing, which is a real outcome and
 * is reported as one.
 */
function buybackOutcome(
  before: number,
  after: number,
  quoteDecimals: number,
  run: { quoteSpent: number; tokensRemoved: number } | null,
  graduated: boolean,
  symbol: string,
  quoteSymbol: string
): string {
  const quoteScale = Math.pow(10, quoteDecimals);
  if (run && run.tokensRemoved > 0) {
    const spent = (run.quoteSpent / quoteScale).toFixed(quoteDecimals === 6 ? 6 : 8);
    const removed = (run.tokensRemoved / TOKEN_DECIMALS_SCALE).toLocaleString("en-US", {
      maximumFractionDigits: 6,
    });
    // What "burned" means depends on where the coin is: a pool coin's tokens
    // are destroyed, a curve coin's are never minted in the first place.
    const fate = graduated
      ? `burned ${removed} ${symbol} for good`
      : `took ${removed} ${symbol} out of the curve for good, never minted`;
    return `Buyback run. ${spent} ${quoteSymbol} from the reserve bought and ${fate}. That ${quoteSymbol} was already held by the coin, so nothing left the wallet that ran it.`;
  }
  if (after >= before) {
    return "Buyback run. Nothing was spent: the reserve is too small to buy a whole token.";
  }
  const scale = quoteScale;
  return `Buyback run. The reserve went from ${(before / scale).toFixed(6)} to ${(
    after / scale
  ).toFixed(6)}.`;
}

function Fallback({ text }: { text: string }) {
  return (
    <main className="max-w-6xl mx-auto px-6 py-16 text-center text-sm text-[var(--text)]/50">{text}</main>
  );
}

/**
 * The graduation rule for one coin, written once.
 *
 * Three places explain where a coin's market goes (under the curve bar, on a
 * graduated coin, and in the transparency panel), and they drifted apart when
 * each carried its own wording. This is the only copy now: the venue recorded
 * for THIS coin decides the sentence, the 20% held back at launch is named, and
 * a claim that is not true of every pool is not made — the LP tokens are said to
 * be sent to 0xdead, not that nobody can ever withdraw liquidity.
 */
function GraduationNote({
  venue,
  symbol,
  quote,
  custody,
}: {
  venue: number | null;
  symbol: string;
  quote: string;
  custody?: string | null;
}) {
  if (venue === 0) {
    return (
      <>
        The creator picked Uptop: 200,000,000 {symbol}, the 20% of supply held
        back at launch, and the {quote} raised by the bonding curve stay in this
        vault
        {custody ? (
          <>
            {" "}
            at{" "}
            <a
              href={explorerAccountUrl(custody)}
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-2 hover:text-[var(--text)]"
              title="Check the vault in the explorer"
            >
              {formatAddress(custody)}
            </a>
          </>
        ) : null}
        , managed by the protocol&apos;s smart contract.
      </>
    );
  }
  if (venue === 1) {
    /* Testnet has no working ThalaSwap pool, and the contract's auto-move is
       switched off there, so a coin recorded as Thala graduates into Uptop's own
       pool. Saying "pooled on ThalaSwap V2" here would contradict what the chain
       actually does, so the sentence follows the network. */
    if (!IS_MAINNET) {
      return (
        <>
          The creator picked ThalaSwap V2. That pool is not live on testnet, so at
          sell-out the 200,000,000 {symbol} held back at launch and the {quote}{" "}
          raised by the bonding curve stay in Uptop&apos;s own pool. The move
          itself runs on mainnet.
        </>
      );
    }
    return (
      <>
        The creator picked ThalaSwap V2: at sell-out the 200,000,000 {symbol} held
        back at launch and the {quote} raised by the bonding curve are pooled on
        ThalaSwap V2, and the LP tokens go to 0xdead in the same transaction.
      </>
    );
  }
  if (venue === 2) {
    if (!IS_MAINNET) {
      return (
        <>
          The creator picked Hyperion. That venue is not open yet, so at sell-out
          the 200,000,000 {symbol} held back at launch and the {quote}{" "}
          raised by the bonding curve stay in Uptop&apos;s own pool.
        </>
      );
    }
    return (
      <>
        The creator picked Hyperion: at sell-out the 200,000,000 {symbol} held
        back at launch and the {quote} raised by the bonding curve are pooled on
        Hyperion, and the LP tokens go to 0xdead in the same transaction.
      </>
    );
  }
  return null;
}

function Stat({
  label,
  value,
  title,
  accent,
}: {
  label: string;
  value: string;
  title?: string;
  /** Colour for a figure whose sign matters, like a change. */
  accent?: string;
}) {
  return (
    <div className="panel-warm p-4 rounded-lg" title={title}>
      <div className="text-xs text-[var(--text)]/60 mb-1">{label}</div>
      <div
        className="data-mono text-lg font-semibold"
        style={accent ? { color: accent } : undefined}
      >
        {value}
      </div>
    </div>
  );
}

function Field({
  label,
  value,
  mono,
  href,
}: {
  label: string;
  value: string;
  mono?: boolean;
  /** Where the value leads, when it names something a reader can open. */
  href?: string;
}) {
  return (
    <div>
      <div className="text-xs text-[var(--text)]/50 mb-1">{label}</div>
      {href ? (
        <a
          href={href}
          className={`text-[var(--text)] break-words underline underline-offset-2 decoration-[var(--text)]/25 hover:decoration-[var(--text)] ${
            mono ? "data-mono text-sm" : ""
          }`}
        >
          {value}
        </a>
      ) : (
        <div className={`text-[var(--text)] break-words ${mono ? "data-mono text-sm" : ""}`}>
          {value}
        </div>
      )}
    </div>
  );
}

