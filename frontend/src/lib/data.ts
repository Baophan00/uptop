"use client";

import {
  APT_FA, CONTRACT_ADDRESS, CURVE_TOKENS, CURVE_TOKENS_BASE, FULLNODE_ENDPOINT, HIDDEN_COINS, TOKEN_DECIMALS, TOKEN_DECIMALS_SCALE, VIRTUAL_TOKEN_INIT_BASE, antiSnipeBps, decimalBelowOne, destinationBpsFor, fn, formatPriceAt, lp, platformBpsFor, priceDecimals, quoteLabel, quoteScale, virtualQuotePerDecade,
} from "./config";
import { view, viewTyped, VIEW_TTL_MS } from "./view";
import { indexerQuery, type IndexerResult } from "./indexer";
import { fetchVenueFor, fetchVenueTrades } from "./venues";
import { parseIndexerTime } from "./time";
import { decodeFeeBps, hexBytesToNumbers } from "./decode";
import {
  changePct,
  replayCurve,
  marketCapOf,
  openingFlatSeries,
  priceBaseAt,
  priceBaseFromAmounts,
  pricePerToken,
  reservesNow,
  TOTAL_SUPPLY,
  TIMEFRAME_SECS,
  type Timeframe,
} from "./curve";

/**
 * On-chain data client with caching.
 *
 * Two things this layer must get right:
 *
 * 1. A coin's token address comes from `all_coins`, zipped by index with the
 *    batch info/curve rows. The info vector does not carry the address, and
 *    the previous decoder read the creator address into the token slot, so
 *    every row was shifted by one.
 * 2. Every amount is in the coin's QUOTE base units. APT has 8 decimals and
 *    USDC has 6 — there is no single divisor. Prices and volumes are divided
 *    by the coin's own quote scale.
 */

// ============================================================
// Types
// ============================================================

export interface BondingCurveState {
  currentPrice: number;
  quoteRaised: number;
  tokensSold: number;
  volume: number;
  tradeCount: number;
  /** Virtual quote reserve, in the coin's quote base units. */
  virtualQuote: number;
  migrated: boolean;
  creatorFees: number;
  totalStaked: number;
  divertedToPlatform: number;
  totalRewarded: number;
}

export interface CoinListItem {
  address: string;
  rank: number;
  /** Unix seconds the coin was created, from `coins_page`. Board sorting needs
      it: newest is the only order the chain itself records for a coin. */
  createdAt: number;
  name: string;
  symbol: string;
  iconUri: string;
  marketCap: number;
  /** In whole quote units. */
  volume: number;
  /** Trade count — not unique traders. */
  traders: number;
  tradeCount: number;
  bondingProgress: number;
  /**
   * True once the curve has sold out and the coin has graduated: it now trades
   * against a pool held inside the contract. Carried on every board row from
   * `curves_page`, so a row can say so with no extra per-coin call.
   */
  migrated: boolean;
  /** Whole quote units per whole token. */
  price: number;
  /**
   * The price this coin opened at: the same curve, with nothing sold yet, on
   * the pair's own dial. What the first buyer paid, and the reference the board
   * measures a change against, because the chain stores no historic price. Both
   * figures come from the same `curvePrice`, so a change can never disagree
   * with the price beside it.
   */
  openingPrice: number;
  quote: number;
  quoteMeta: string;
  quoteSymbol: string;
  quoteDecimals: number;
  /**
   * The coin's OWN total trade fee in bps, 0 to 200, read from `coins_page` /
   * `coin_page`. Every fee display must derive from this, never a global rate.
   */
  feeBps: number;
  creator: string;
  creatorFees?: number;
  totalStaked: number;
  divertedToPlatform: number;
  totalRewarded: number;
  /**
   * The venue holding this coin's liquidity, when it was handed over. Absent
   * for every other coin.
   *
   * A board is a market view, so it reads these: after a handover the coin
   * trades on the venue and the contract's own numbers stop moving. The stats
   * page deliberately keeps the contract's volume, because the platform's and
   * the creator's fees are computed from that and neither earns on venue trades.
   */
  venue?: {
    /** Whole quote units traded on the venue. */
    volume: number;
    /** Swaps on the venue. */
    trades: number;
    /** Whole quote per whole token, live from the venue's pool. */
    price: number;
  };

  /** False when a coin has never had a staker, so the 20% went to the platform. */
  rewardsLive: boolean;
}

export interface CoinDetail extends CoinListItem {
  description: string;
  website: string;
  twitter: string;
  telegram: string;
  createdAt: number;
  currentSupply: number;
  quoteRaised: number;
  /** @deprecated kept for existing pages; equals quoteRaised. */
  aptRaised: number;
  curveTokens: number;
  /** True while the opening anti-snipe window is active. */
  inLaunchWindow: boolean;
  /** Total fee bps that currently applies to a buy: the coin's own fee plus the anti-snipe tier. */
  effectiveBuyFeeBps: number;
  /**
   * The coin's own fee, split by the chain: the platform's 30% and the
   * share the coin's destination receives. Read from `fee_model(token)`.
   */
  platformFeeBps: number;
  destinationFeeBps: number;
  /**
   * True once the curve has sold out and the coin has graduated into the
   * contract's own pool. Same flag as {@link CoinListItem.migrated}; this
   * alias names it for the graduated state the trade page reads.
   */
  graduated: boolean;
  /**
   * The contract's own pool, present only once the coin is graduated. Null
   * while the curve is still open or when the pool reads fail, so the page
   * falls back to the curve rather than showing a made-up reserve.
   */
  pool: CoinPool | null;
}

/**
 * A graduated coin's pool, held inside the contract itself.
 *
 * Once a coin's curve sells out, the quote it raised plus the tokens held
 * back from supply become a constant-product pool and trading continues in
 * both directions. There is no LP token and no outside venue: these reserves
 * are only ever this contract's own state, read straight from the chain.
 */
export interface CoinPool {
  /** Pool quote reserve, in whole quote units. */
  quote: number;
  /** Pool token reserve, in whole tokens. */
  tokens: number;
  /** Whole quote units per whole token, from the pool's own price view. */
  price: number;
}

export interface Candle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface Trade {
  id: string;
  trader: string;
  tokenAddress: string;
  type: "buy" | "sell" | "transfer";
  amount: number;
  price: number;
  timestamp: number;
  transactionHash: string;
  /**
   * Set on a row the client placed itself from a chain estimate while waiting
   * for the indexer to report the real fill. Never comes from the indexer.
   */
  pending?: boolean;
}

export interface ChatMessage {
  sender: string;
  content: string;
  timestamp: number;
}

export interface Transaction {
  hash: string;
  type: "buy" | "sell" | "create" | "chat" | "claim";
  tokenAddress: string;
  amount: number;
  timestamp: number;
  success: boolean;
}

export interface Position {
  staked: number;
  pending: number;
  /** The same stake in base units, exact, for sizing a full unstake. */
  stakedRaw: string;
}

// ============================================================
// Indexer helper
// ============================================================

/**
 * Full three-state read, for callers that surface indexer health to the UI.
 *
 * `ttl` is the cache lifetime in ms (kept for signature compatibility with the
 * old helper); `force` skips a fresh cache entry so a post-transaction poll can
 * see a trade the moment the indexer has it.
 */
async function queryIndexerResult<T>(
  query: string,
  variables: Record<string, unknown> = {},
  ttl = 10_000,
  force = false
): Promise<IndexerResult<T>> {
  return indexerQuery<T>(query, variables, { ttlMs: ttl, force });
}

/**
 * The value only — the historical shape every existing caller expects.
 *
 * Goes through the rate-limit-aware `indexerQuery`, so success, cache and
 * failure are all handled in one place; a failed read resolves to `null`, as
 * before, which callers already coalesce with `?? []`.
 */
async function queryIndexer<T>(
  query: string,
  variables: Record<string, unknown> = {},
  ttl = 10_000
): Promise<T | null> {
  return (await queryIndexerResult<T>(query, variables, ttl)).data;
}

// ============================================================
// Decoders — indices must match the Move view's push order
// ============================================================

const addr = (s: string) => (s?.startsWith("0x") ? s : `0x${s}`);

/** Raw row from `all_coin_info` / `coin_info`. */
interface RawInfo {
  creator: string;
  name: string;
  symbol: string;
  iconUri: string;
  description: string;
  website: string;
  twitter: string;
  telegram: string;
  quote: number;
  quoteMeta: string;
  createdAt: number;
}

/** Raw row from `all_coin_curves` / `coin_curve`. */
interface RawCurve {
  currentPrice: number;
  quoteRaised: number;
  tokensSold: number;
  volume: number;
  tradeCount: number;
  /** Virtual quote reserve, in the coin's quote base units. */
  virtualQuote: number;
  migrated: boolean;
  creatorFees: number;
  totalStaked: number;
  accPerShare: string;
  divertedToPlatform: number;
  totalRewarded: number;
}

/** [creator, name, symbol, icon_uri, description, website, twitter, telegram, quote, quote_meta, created_at] */
function decodeInfo(row: unknown[]): RawInfo | null {
  if (!row || row.length < 11) return null;
  return {
    creator: addr(String(row[0])),
    name: String(row[1] ?? ""),
    symbol: String(row[2] ?? ""),
    iconUri: String(row[3] ?? ""),
    description: String(row[4] ?? ""),
    website: String(row[5] ?? ""),
    twitter: String(row[6] ?? ""),
    telegram: String(row[7] ?? ""),
    quote: Number(row[8]) || 1,
    quoteMeta: addr(String(row[9] ?? "0xa")),
    createdAt: Number(row[10]) || 0,
  };
}

/** [price, quote_raised, tokens_sold, volume, trade_count, virtual_quote, migrated, creator_fees, total_staked, acc_per_share, diverted_to_platform, total_rewarded] */
function decodeCurve(row: unknown[]): RawCurve | null {
  if (!row || row.length < 12) return null;
  const migrated = row[6];
  return {
    currentPrice: Number(row[0]) || 0,
    quoteRaised: Number(row[1]) || 0,
    tokensSold: Number(row[2]) || 0,
    volume: Number(row[3]) || 0,
    tradeCount: Number(row[4]) || 0,
    virtualQuote: Number(row[5]) || 0,
    migrated: migrated === true || String(migrated) === "true",
    creatorFees: Number(row[7]) || 0,
    totalStaked: Number(row[8]) || 0,
    accPerShare: String(row[9] ?? "0"),
    divertedToPlatform: Number(row[10]) || 0,
    totalRewarded: Number(row[11]) || 0,
  };
}

/**
 * A coin's price in whole quote units, worked out from the curve's reserves
 * instead of the price field the contract hands back.
 *
 * Why: that field is an integer in the quote asset's smallest unit, and the
 * rounding is brutal for a 6-decimal quote. A fresh stablecoin pair stores 4
 * for a true 4.771, so its market cap read 16% low, while an APT pair (8
 * decimals, 477) was off by 0.02%.
 *
 * The reserves are exact and need no extra call. A curve opens with its pair's
 * dial (`virtual_quote_per_decade`: 5 119 whole APT units, 4 095 stablecoin
 * units) against `VIRTUAL_TOKEN_INIT` whole tokens, and the product of the two
 * never changes, so the current token reserve is the opening one minus
 * everything sold and the current quote reserve follows from it. The dial is a
 * parameter, never a constant read here: an APT pair and a USDC pair do not open
 * on the same number, and using one for both mispriced every stablecoin coin.
 */
function curvePrice(vqPerDecade: number, tokensSoldBase: number, fallback: number): number {
  const vtOpen = Number(VIRTUAL_TOKEN_INIT_BASE) / TOKEN_DECIMALS_SCALE;
  const vt = vtOpen - tokensSoldBase / TOKEN_DECIMALS_SCALE;
  if (!(vt > 0)) return fallback;
  return (vqPerDecade * vtOpen) / (vt * vt);
}

function buildItem(
  address: string,
  info: RawInfo,
  curve: RawCurve,
  feeBps: number
): CoinListItem {
  const scale = quoteScale(info.quote, info.quoteMeta);
  // The coin's OWN dial when the read carries it: an FA pair launched before the
  // dial was split must keep the curve it was actually created on, exactly as
  // `sellout_quote_for` does on chain. Only a row without it falls back to the
  // number its pair opens on today.
  const vqPerDecade =
    curve.virtualQuote > 0 ? curve.virtualQuote / scale : virtualQuotePerDecade(info.quote);
  const price = curvePrice(vqPerDecade, curve.tokensSold, curve.currentPrice / scale);
  // The same curve with nothing sold: what the first buyer paid.
  const openingPrice = curvePrice(vqPerDecade, 0, price);

  return {
    address,
    rank: 0,
    createdAt: 0,
    name: info.name,
    symbol: info.symbol,
    iconUri: info.iconUri,
    marketCap: price * TOTAL_SUPPLY,
    volume: curve.volume / scale,
    traders: curve.tradeCount,
    tradeCount: curve.tradeCount,
    bondingProgress: Math.min(
      100,
      (curve.tokensSold / CURVE_TOKENS_BASE) * 100
    ),
    migrated: curve.migrated,
    price,
    openingPrice,
    quote: info.quote,
    quoteMeta: info.quoteMeta,
    // The label comes from the coin's own quote metadata, so a pair quoted in
    // USDt or an LST is never mislabelled USDC.
    quoteSymbol: quoteLabel(info.quote, info.quoteMeta),
    quoteDecimals: Math.round(Math.log10(scale)),
    feeBps,
    creator: info.creator,
    creatorFees: curve.creatorFees / scale,
    totalStaked: curve.totalStaked / TOKEN_DECIMALS_SCALE,
    divertedToPlatform: curve.divertedToPlatform / scale,
    totalRewarded: curve.totalRewarded / scale,
    rewardsLive: curve.totalStaked > 0,
  };
}

/** The all-zero curve, for a coin whose curve row could not be read. */
const ZERO_CURVE: RawCurve = {
  currentPrice: 0, quoteRaised: 0, tokensSold: 0, volume: 0,
  tradeCount: 0, virtualQuote: 0, migrated: false, creatorFees: 0,
  totalStaked: 0, accPerShare: "0", divertedToPlatform: 0, totalRewarded: 0,
};

// ============================================================
// Packed BCS rows — the aggregate views' byte format
// ============================================================
//
// `coin_page` returns `pack_coin_info(c)` / `pack_coin_curve(c)` — the SAME
// bytes `all_coin_info` / `all_coin_curves` emit for one coin: a
// `vector<vector<u8>>` whose every element is one field's BCS encoding, which
// the node serialises as a hex string. Rebuilding the positional row that
// `coin_info` / `coin_curve` return hands those blobs to the SAME decoders
// ({@link decodeInfo} / {@link decodeCurve}) the individual views already use,
// so there is one decode path for both.

/** Canonical `0x…` address from its 32 BCS bytes (leading zeros stripped, as the node emits it). */
function bcsAddress(hex: string): string {
  const h = String(hex ?? "").replace(/^0x/, "").replace(/^0+/, "").toLowerCase();
  return `0x${h || "0"}`;
}

/** BCS `String` / `vector<u8>`: a ULEB128 length prefix, then that many UTF-8 bytes. */
function bcsString(hex: string): string {
  const bytes = hexBytesToNumbers(hex);
  let len = 0;
  let shift = 0;
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i++];
    len |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return new TextDecoder().decode(new Uint8Array(bytes.slice(i, i + len)));
}

/** Little-endian BCS integer (u8, u64, u128) → the decimal text the typed views return. */
function bcsUint(hex: string): string {
  const bytes = hexBytesToNumbers(hex);
  let v = BigInt(0);
  for (let i = bytes.length - 1; i >= 0; i--) v = (v << BigInt(8)) | BigInt(bytes[i] & 0xff);
  return v.toString();
}

/** BCS `bool`: one byte. */
function bcsBool(hex: string): boolean {
  return (hexBytesToNumbers(hex)[0] ?? 0) === 1;
}

/** Packed info blobs → the positional row `coin_info` returns. */
function packedInfoRow(blobs: unknown): unknown[] | null {
  if (!Array.isArray(blobs) || blobs.length < 11) return null;
  const b = (i: number) => String(blobs[i] ?? "0x");
  return [
    bcsAddress(b(0)), bcsString(b(1)), bcsString(b(2)), bcsString(b(3)),
    bcsString(b(4)), bcsString(b(5)), bcsString(b(6)), bcsString(b(7)),
    bcsUint(b(8)), bcsAddress(b(9)), bcsUint(b(10)),
  ];
}

/** Packed curve blobs → the positional row `coin_curve` returns. */
function packedCurveRow(blobs: unknown): unknown[] | null {
  if (!Array.isArray(blobs) || blobs.length < 12) return null;
  const b = (i: number) => String(blobs[i] ?? "0x");
  return [
    bcsUint(b(0)), bcsUint(b(1)), bcsUint(b(2)), bcsUint(b(3)),
    bcsUint(b(4)), bcsUint(b(5)), bcsBool(b(6)), bcsUint(b(7)),
    bcsUint(b(8)), bcsUint(b(9)), bcsUint(b(10)), bcsUint(b(11)),
  ];
}

// ============================================================
// Coin list
// ============================================================

export async function fetchAllCoinAddresses(): Promise<string[]> {
  try {
    const res = await view<string[]>(lp("all_coins"), [], VIEW_TTL_MS);
    const list = (res?.[0] as unknown as string[]) ?? [];
    return list
      .map((s) => addr(String(s)))
      .filter((a) => !HIDDEN_COINS.has(a));
  } catch {
    return [];
  }
}

/**
 * Every coin in 2 RPC calls regardless of count.
 *
 * Uses the typed `coins_page` / `curves_page` views, which return parallel
 * positionally-aligned vectors. The older `all_coin_info` / `all_coin_curves`
 * views return a flat vector of BCS blobs — easy to mis-decode by a row, and
 * they were. These views cannot shift a row.
 */
export async function fetchAllCoins(force = false): Promise<CoinListItem[]> {
  const [info, curve] = await Promise.all([
    view<unknown[]>(lp("coins_page"), [], VIEW_TTL_MS, force),
    view<unknown[]>(lp("curves_page"), [], VIEW_TTL_MS, force),
  ]);
  if (!info || !curve || info.length < 9 || curve.length < 10) return [];

  // NINE parallel vectors: (tokens, creators, names, symbols, icons, quotes,
  // quote_metas, created_at, fee_bps). `quotes` is a `vector<u8>`, which the REST
  // layer serialises as one hex string, so it is decoded byte by byte.
  // `fee_bps` is a `vector<u16>` and arrives as a real array of numbers: decoding
  // that as hex read "200,200,…" two characters at a time and reported a coin
  // charging 2% as 0.32%. Both shapes are accepted here, because which one a node
  // renders is its own choice.
  // `created_at` (index 7) is the chain's own record of when a coin was made,
  // which is what the board's Newest order reads.
  const [
    tokens, creators, names, symbols, icons, quoteHex, metas, createdAts, fees,
  ] = info as [
    string[], string[], string[], string[], string[], string, string[], string[],
    string | number[],
  ];

  const [
    prices, raised, sold, volumes, trades, migrated, cfees, staked, diverted, rewarded,
  ] = curve as [
    string[], string[], string[], string[], string[], boolean[],
    string[], string[], string[], string[]
  ];

  const quoteBytes = hexBytesToNumbers(quoteHex);
  const feeBytes = decodeFeeBps(fees);

  const n = Math.min(
    tokens.length, creators.length, names.length, symbols.length, icons.length,
    metas.length, createdAts.length, quoteBytes.length, feeBytes.length,
    prices.length, raised.length, sold.length, volumes.length, trades.length,
    migrated.length, cfees.length, staked.length, diverted.length, rewarded.length
  );
  if (n === 0) return [];

  const rows: CoinListItem[] = [];
  for (let i = 0; i < n; i++) {
    const quote = quoteBytes[i] || 1;
    const meta = addr(String(metas[i] ?? "0xa"));
    const scale = quoteScale(quote, meta);
    const supply = Number(sold[i]) / TOKEN_DECIMALS_SCALE;
    // The board's own price, from the reserves rather than the rounded field:
    // see `curvePrice`. `curves_page` carries no per-coin virtual quote, so this
    // row uses the dial its pair opens on — the same number the chain freezes
    // into a coin created today on that pair.
    const price = curvePrice(
      virtualQuotePerDecade(quote),
      Number(sold[i]) || 0,
      Number(prices[i]) / scale
    );
    // The same curve with nothing sold: what the first buyer paid.
    const openingPrice = curvePrice(virtualQuotePerDecade(quote), 0, price);

    rows.push({
      address: addr(String(tokens[i])),
      rank: 0,
      createdAt: Number(createdAts[i]) || 0,
      name: String(names[i] ?? ""),
      symbol: String(symbols[i] ?? ""),
      iconUri: String(icons[i] ?? ""),
      marketCap: price * TOTAL_SUPPLY,
      volume: Number(volumes[i]) / scale,
      traders: Number(trades[i]) || 0,
      tradeCount: Number(trades[i]) || 0,
      bondingProgress: Math.min(
        100,
        (Number(sold[i]) / CURVE_TOKENS_BASE) * 100
      ),
      // `curves_page` carries the graduated flag as its sixth vector; the info
      // view (`coins_page`) does not. Reading it here means a board row can
      // show graduation with no extra per-coin call.
      migrated: migrated[i] === true || String(migrated[i]) === "true",
      price,
      openingPrice,
      quote,
      quoteMeta: meta,
      quoteSymbol: quoteLabel(quote, meta),
      quoteDecimals: Math.round(Math.log10(scale)),
      feeBps: feeBytes[i] ?? 0,
      creator: addr(String(creators[i])),
      creatorFees: Number(cfees[i]) / scale,
      totalStaked: Number(staked[i]) / TOKEN_DECIMALS_SCALE,
      divertedToPlatform: Number(diverted[i]) / scale,
      totalRewarded: Number(rewarded[i]) / scale,
      rewardsLive: Number(staked[i]) > 0,
    });
  }

  // A graduated coin may have been handed to a venue, where its liquidity and
  // its trades live now. Only graduated rows are asked: one cached view per
  // such row, plus one indexer read when a venue really holds it. Every other
  // row is untouched, which is the whole board for a launchpad with nothing
  // graduated on it.
  await Promise.all(
    rows
      .filter((r) => r.migrated)
      .map(async (r) => {
        const held = await fetchVenueFor(r.address, r.quoteMeta, r.quoteDecimals);
        if (!held) return;
        const history = await fetchVenueTrades(held.pool, r.address, r.quoteMeta);
        r.venue = {
          volume:
            (history?.trades.reduce((s, t) => s + t.quoteAmountBase, 0) ?? 0) /
            10 ** r.quoteDecimals,
          trades: history?.trades.length ?? 0,
          price: held.price,
        };
      })
  );

  // Drop coins that must not appear in the UI (demo-scale constants, etc.).
  const visible = rows.filter((r) => !HIDDEN_COINS.has(r.address));

  return visible
    .sort((a, b) => b.marketCap - a.marketCap)
    .map((r, i) => ({ ...r, rank: i + 1 }));
}

export async function fetchAllCoinsFast(): Promise<CoinListItem[]> {
  // Cached, not forced: the board and the home page can ask within the same
  // second, and a forced read turned that into two identical paid calls.
  return fetchAllCoins(false);
}

// ============================================================
// Pool — a graduated coin's own market, held inside the contract
// ============================================================
//
// When a bonding curve sells out the coin does not stop. The quote the curve
// raised plus the tokens held back from supply become a constant-product pool
// INSIDE the contract, and trading continues in both directions against it.
// The reserves and price below are read straight from the contract's pool
// views, never computed in the browser, so a display cannot drift from what a
// trade will actually do. There is no LP token: the liquidity sits in the
// contract and nobody holds a position in it.

/**
 * A graduated coin's pool state, read from `pool_reserves_of` and `pool_price`.
 *
 * Callers pass the coin's own quote decimals so both reserves are scaled to
 * whole units. Returns null when either read fails, so a page keeps showing
 * the curve rather than inventing a reserve.
 */
export async function fetchPoolState(
  token: string,
  quoteDecimals: number
): Promise<CoinPool | null> {
  try {
    const [reserves, priceRaw] = await Promise.all([
      view<string[]>(lp("pool_reserves_of"), [token], VIEW_TTL_MS),
      view<string[]>(lp("pool_price"), [token], VIEW_TTL_MS),
    ]);
    if (!reserves || reserves.length < 2) return null;
    const scale = Math.pow(10, quoteDecimals);
    return {
      quote: Number(reserves[0]) / scale,
      tokens: Number(reserves[1]) / TOKEN_DECIMALS_SCALE,
      price: Number(priceRaw?.[0] ?? 0) / scale,
    };
  } catch {
    return null;
  }
}

export async function fetchCoinDetail(token: string): Promise<CoinDetail | null> {
  if (HIDDEN_COINS.has(addr(token))) return null;
  const [info, curve, model] = await Promise.all([
    view<string[]>(lp("coin_info"), [token], VIEW_TTL_MS),
    view<string[]>(lp("coin_curve"), [token], VIEW_TTL_MS),
    fetchFeeModel(token),
  ]);
  if (!info || info.length < 11) return null;

  const decoded = decodeInfo(info as unknown as string[]);
  if (!decoded) return null;
  const c = decodeCurve(curve as unknown as string[]) ?? ZERO_CURVE;

  // The coin's own fee, read from `fee_model`; a failed read falls back to the
  // coin charging nothing rather than inventing a rate.
  const feeBps = model?.totalBps ?? 0;
  const item = buildItem(token, decoded, c, feeBps);
  const scale = quoteScale(decoded.quote, decoded.quoteMeta);
  const now = Math.floor(Date.now() / 1000);
  const ageSecs = Math.max(0, now - decoded.createdAt);
  const inWindow = ageSecs <= 2;

  // A graduated coin trades against a pool inside the contract, not the
  // curve. Read its reserves and price now so the detail carries them.
  const pool = item.migrated
    ? await fetchPoolState(token, Math.round(Math.log10(scale)))
    : null;

  return {
    ...item,
    description: decoded.description,
    website: decoded.website,
    twitter: decoded.twitter,
    telegram: decoded.telegram,
    createdAt: decoded.createdAt,
    currentSupply: c.tokensSold / TOKEN_DECIMALS_SCALE,
    quoteRaised: c.quoteRaised / scale,
    aptRaised: c.quoteRaised / scale,
    /** Whole tokens the curve will sell before it is sold out. */
    curveTokens: CURVE_TOKENS,
    inLaunchWindow: inWindow,
    // The real fee on a buy right now: the coin's OWN fee plus the anti-snipe
    // surcharge, which falls to zero once the coin is 3s old.
    effectiveBuyFeeBps: feeBps + antiSnipeBps(ageSecs),
    // The chain's own split of the coin's fee, from `fee_model`.
    platformFeeBps: model?.platformBps ?? platformBpsFor(feeBps),
    destinationFeeBps: model?.destinationBps ?? destinationBpsFor(feeBps),
    graduated: item.migrated,
    pool,
  };
}

/** Where a coin's share of its fee goes, and how much buyback is waiting to be spent. */
export interface FeeDestination {
  /** 0 creator, 1 holders, 2 buyback and burn. */
  mode: number;
  /** Quote base units set aside for buyback. */
  buyback: number;
}

export async function fetchFeeDestination(
  token: string,
  force = false
): Promise<FeeDestination | null> {
  try {
    const res = await view<string[]>(lp("fee_destination"), [token], VIEW_TTL_MS, force);
    if (!res || res.length < 2) return null;
    return { mode: Number(res[0]), buyback: Number(res[1]) };
  } catch {
    return null;
  }
}

/**
 * A coin's own fee model, exactly as the chain splits it:
 * `fee_model(token) -> (total_bps, platform_bps, destination_bps)`.
 *
 * The platform takes 30% of the coin's fee, taken INSIDE it, so the destination
 * receives the other 70%: a 0.3% coin pays the platform 0.09% of a trade and
 * its destination 0.21%. `null` when the read fails, so a caller falls back to the
 * generic model rather than inventing a split.
 */
export interface FeeModel {
  totalBps: number;
  platformBps: number;
  destinationBps: number;
}

export async function fetchFeeModel(
  token: string,
  force = false
): Promise<FeeModel | null> {
  try {
    const res = await view<string[]>(lp("fee_model"), [token], VIEW_TTL_MS, force);
    if (!res || res.length < 3) return null;
    return {
      totalBps: Number(res[0]) || 0,
      platformBps: Number(res[1]) || 0,
      destinationBps: Number(res[2]) || 0,
    };
  } catch {
    return null;
  }
}

/**
 * What the approved list on chain says about one quote asset: whether it is
 * listed, whether new launches against it are switched on, the asset's decimals,
 * the curve dial it is approved with, its picker group, and the venues a coin
 * quoted in it may graduate to (a bitmask, bit `1 << venue`).
 *
 * This is the authority, not the interface's own list: only an asset the chain
 * has a row for can be launched against, so the picker reads the row rather than
 * trusting a constant. `null` means the read failed or the package predates the
 * list, and the caller then falls back to its own copy instead of inventing one.
 */
export interface QuoteConfigRead {
  listed: boolean;
  enabled: boolean;
  decimals: number;
  dial: number;
  group: number;
  /** Bitmask of allowed graduation venues. */
  venues: number;
}

export async function fetchQuoteConfig(meta: string): Promise<QuoteConfigRead | null> {
  if (!meta) return null;
  try {
    const res = await view<unknown[]>(fn("quote_registry", "quote_config"), [meta], VIEW_TTL_MS);
    const row = Array.isArray(res) && Array.isArray(res[0]) ? (res[0] as unknown[]) : (res as unknown[]);
    if (!row || row.length < 6) return null;
    return {
      listed: Boolean(row[0]),
      enabled: Boolean(row[1]),
      decimals: Number(row[2]),
      dial: Number(row[3]),
      group: Number(row[4]),
      venues: Number(row[5]),
    };
  } catch {
    return null;
  }
}

/**
 * The sell-out target a coin launched NOW on this pair would carry, in whole
 * quote units, read from the chain so a preview can never disagree with the
 * curve the chain will build. `null` when the read fails or the asset has no
 * approved row, in which case the caller says nothing rather than guessing.
 */
export async function fetchSelloutQuoteForPair(
  quoteId: number,
  quoteMeta: string,
  quoteDecimals: number
): Promise<number | null> {
  try {
    const res = await view<string[]>(
      lp("sellout_quote_for_pair"),
      [quoteId, quoteMeta],
      VIEW_TTL_MS
    );
    const raw = res?.[0];
    if (raw === undefined || raw === null) return null;
    const base = Number(raw);
    if (!Number.isFinite(base) || base <= 0) return null;
    return base / Math.pow(10, quoteDecimals);
  } catch {
    return null;
  }
}

/**
 * Where a coin's market goes when its curve sells out, as the contract recorded
 * it at creation: 0 keeps it here, 1 hands it to ThalaSwap V2, 2 is Hyperion.
 *
 * Returns null when the package on chain has no venue record at all (a package
 * published before the choice existed), which is a different answer from any of
 * the three and is not guessed at here.
 */
export async function fetchCoinVenue(token: string): Promise<number | null> {
  try {
    const res = await view<string[]>(fn("venue_book", "venue_of"), [token], VIEW_TTL_MS);
    const raw = res?.[0];
    if (raw === undefined || raw === null) return null;
    const id = Number(raw);
    return Number.isFinite(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * The quote a coin's curve must raise before it sells out, in whole quote
 * units, read from the chain.
 *
 * This is the real per-coin graduation amount. It is computed inside the
 * contract from the coin's OWN opening reserve, so it belongs to the pair and to
 * the coin, never to the decimals: an APT coin raises 15 000.7326 APT, a
 * stablecoin coin exactly 12 000 USDC, and a coin launched before either figure
 * changed keeps the one it was created with. Never hardcode it for a coin.
 * Returns null when the
 * read fails or the view is not present, so the caller falls back to generic
 * copy instead of inventing a number.
 */
export async function fetchSelloutQuote(
  token: string,
  quoteDecimals: number
): Promise<number | null> {
  try {
    const res = await view<string[]>(lp("sellout_quote_for"), [token], VIEW_TTL_MS);
    const raw = res?.[0];
    if (raw === undefined || raw === null) return null;
    const value = Number(raw) / Math.pow(10, quoteDecimals);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * What the curve would return right now, straight from the contract.
  *
  * Read from the chain rather than computed in the browser, so a preview and
  * an optimistic row cannot drift from what `buy`/`sell` will actually do.
  * Valid only at the instant it is read — a trade landing first moves it.
  */
 export interface Estimate {
   /** Tokens out for a buy, quote out for a sell. Whole units. */
   out: number;
   /** Fee paid, in whole units of the input asset. */
   fee: number;
 }

 export async function fetchTradeEstimate(
   token: string,
   side: "buy" | "sell",
   amount: number,
   quoteDecimals: number
 ): Promise<Estimate | null> {
   if (!amount || amount <= 0) return null;
   const inDecimals = side === "buy" ? quoteDecimals : TOKEN_DECIMALS;
   const outDecimals = side === "buy" ? TOKEN_DECIMALS : quoteDecimals;
   try {
     const inUnits = Math.floor(amount * Math.pow(10, inDecimals));
     if (inUnits <= 0) return null;
     const res = await view<string[]>(
       lp(side === "buy" ? "buy_estimate" : "sell_estimate"),
       [token, String(inUnits)],
       VIEW_TTL_MS
     );
     if (!res || res.length < 2) return null;
     return {
       out: Number(res[0]) / Math.pow(10, outDecimals),
       fee: Number(res[1]) / Math.pow(10, inDecimals),
     };
   } catch {
     return null;
   }
 }

 /**
 * Smallest buy that yields a whole token, in whole quote units.
 * The curve trades in whole-token lots, so anything below this reverts.
 */
export async function fetchMinQuoteIn(
  token: string,
  quoteDecimals: number
): Promise<number> {
  try {
    const res = await view<string[]>(lp("min_quote_in"), [token], VIEW_TTL_MS);
    return Number(res?.[0] ?? 0) / Math.pow(10, quoteDecimals);
  } catch {
    return 0;
  }
}

/**
 * What the contract's own record says a buyback did.
 *
 * Read from the transaction that ran it, so the tokens taken out and the quote
 * spent are the chain's figures, never something the page derived. Returns null
 * when the read fails or the transaction carried no buyback event; the caller
 * then reports the reserve alone rather than inventing a number.
 */
export async function fetchBuybackRun(
  hash: string
): Promise<{ quoteSpent: number; tokensRemoved: number } | null> {
  if (!hash) return null;
  try {
    const res = await fetch(`${FULLNODE_ENDPOINT}/transactions/by_hash/${hash}`, {
      cache: "no-store",
    });
    if (!res.ok) return null;
    const tx = await res.json();
    for (const e of tx?.events ?? []) {
      const name = String(e?.type ?? "");
      if (!name.includes("::launchpad::") || !name.includes("Buyback")) continue;
      const spent = Number(e?.data?.quote_spent ?? 0);
      const removed = Number(e?.data?.tokens_removed ?? 0);
      if (spent > 0 || removed > 0) return { quoteSpent: spent, tokensRemoved: removed };
    }
    return null;
  } catch {
    return null;
  }
}

/** ThalaSwap v2's package. Mainnet only: a chain without it never routes here. */
const THALA_VENUE = "0x7730cd28ee1cdc9e999336cbc430f99e7c44397c0aa77516f6f23a78559bb5";

/** One read on the venue's own package, served by the fullnode. */
async function thalaView<T>(fnName: string, args: unknown[]): Promise<T> {
  const res = await fetch(`${FULLNODE_ENDPOINT}/view`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      function: `${THALA_VENUE}::pool::${fnName}`,
      type_arguments: [],
      arguments: args,
    }),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`venue read failed: ${fnName}`);
  return (await res.json()) as T;
}

/**
 * The venue's own preview for a station trade: exactly what the swap would
 * return at this moment, in base units of the output asset.
 *
 * Read from the venue's `preview_swap_exact_in_weighted` view, the same call a
 * trader on the venue's own site would get, so the figure on screen and the
 * floor sent with the trade come from the chain rather than from arithmetic we
 * did ourselves. Returns null when any step of the read fails, and the caller
 * then sends the trade with no floor rather than with a guessed one.
 */
export async function fetchThalaEstimate(
  token: string,
  quoteMeta: string,
  side: "buy" | "sell",
  amountIn: number
): Promise<number | null> {
  try {
    const market = await view<string[]>(lp("thala_market_of"), [token], VIEW_TTL_MS);
    const row = Array.isArray(market) && Array.isArray(market[0]) ? market[0] : (market as unknown as string[]);
    const pool = String(row?.[0] ?? "");
    if (!/^0x0*[1-9a-f]/i.test(pool)) return null;
    if (!amountIn || amountIn <= 0) return null;

    const assets = await thalaView<string[][]>("pool_assets_metadata", [pool]);
    const list = (Array.isArray(assets[0]) ? assets[0] : assets) as unknown as (string | { inner?: string })[];
    const metadatas = (list ?? []).map((a) => (typeof a === "string" ? a : String(a?.inner ?? ""))).map((a) => addr(a));
    const tokenMeta = addr(token);
    const quote = addr(quoteMeta);
    const idxToken = metadatas.indexOf(tokenMeta);
    const idxQuote = metadatas.indexOf(quote);
    if (idxToken < 0 || idxQuote < 0) return null;
    const from = side === "buy" ? idxQuote : idxToken;
    const to = side === "buy" ? idxToken : idxQuote;

    const preview = await thalaView<Record<string, string>[]>("preview_swap_exact_in_weighted", [
      pool,
      metadatas[from],
      metadatas[to],
      String(Math.floor(amountIn)),
      { vec: [] },
    ]);
    const out = Number(preview?.[0]?.amount_out ?? NaN);
    return Number.isFinite(out) && out > 0 ? out : null;
  } catch {
    return null;
  }
}

/**
 * Where a coin's market lives now: 0 in this contract's own pool, 1 on the
 * venue a graduated coin moves to (ThalaSwap v2). A read that fails answers 0,
 * so a chain without the view — testnet, where the venue is not deployed —
 * keeps trading in the pool, exactly as it always has.
 */
export async function fetchStationRoute(token: string): Promise<0 | 1> {
  try {
    const res = await view<string | number>(lp("station_of"), [token], VIEW_TTL_MS);
    const value = Array.isArray(res) ? Number(res[0]) : Number(res);
    return value === 1 ? 1 : 0;
  } catch {
    return 0;
  }
}

/** The wallet behind a coin's latest buyback, or null before the first one. */
export async function fetchBuybackRunner(token: string): Promise<string | null> {
  try {
    const res = await view<string>(lp("buyback_log_runner"), [token], VIEW_TTL_MS);
    const runner = typeof res === "string" ? res : Array.isArray(res) ? String(res[0] ?? "") : "";
    if (!runner || /^0x0+$/i.test(runner)) return null;
    return runner;
  } catch {
    return null;
  }
}

/**
 * The hash of the transaction behind a coin's latest buyback.
 *
 * The contract keeps which wallet ran it and the second it ran in. The indexer
 * is asked for that wallet's buyback in that same second, and the node turns
 * its version into the hash the explorer links by. Every step reads the chain,
 * so a link only appears when it truly resolves; if any step comes up empty the
 * caller shows the figures with no link rather than a dead one.
 */
export async function fetchBuybackTxHash(
  runner: string | null,
  lastAt: number
): Promise<string | null> {
  if (!runner || !lastAt) return null;
  const iso = (sec: number) => new Date(sec * 1000).toISOString().replace("Z", "");
  const res = await indexerQuery<{ user_transactions: { version: number }[] }>(
    // The indexer types this column as `timestamp`, not `timestamptz`: declared
    // the other way the query is rejected outright, which is how the link went
    // missing the first time.
    `query ($s: String!, $f: String!, $lo: timestamp!, $hi: timestamp!) {
       user_transactions(
         where: {
           sender: { _eq: $s }
           entry_function_function_name: { _eq: $f }
           timestamp: { _gte: $lo, _lte: $hi }
         }
         order_by: { version: desc }
         limit: 1
       ) { version }
     }`,
    { s: runner, f: "execute_buyback", lo: iso(lastAt - 1), hi: iso(lastAt + 1) },
    { ttlMs: 60_000 }
  );
  const version = res.data?.user_transactions?.[0]?.version;
  if (!version) return null;
  try {
    const r = await fetch(`${FULLNODE_ENDPOINT}/transactions/by_version/${version}`, {
      cache: "no-store",
    });
    if (!r.ok) return null;
    const tx = await r.json();
    const hash = String(tx?.hash ?? "");
    return hash.startsWith("0x") ? hash : null;
  } catch {
    return null;
  }
}

/** A coin's buyback history, from the contract's own log. */
export interface BuybackLog {
  runs: number;
  quoteTotal: number;
  tokensTotal: number;
  lastQuote: number;
  lastTokens: number;
  lastAt: number;
}

/**
 * What every visitor sees about a coin's buybacks.
 *
 * Read from the contract, so the figures are the same for everyone rather than
 * belonging to whichever wallet pressed the button. Base units throughout: the
 * caller scales for display. Returns null on a failed read, and the caller then
 * shows nothing rather than a zero it cannot stand behind.
 */
/** The highest trade fee the DEPLOYED contract accepts, in bps. The app's own
 * ceiling is only the target: a running package may be older and stricter, and
 * the wallet checks the deployed rule before it signs. */
export async function fetchMaxFeeBps(force = false): Promise<number | null> {
  try {
    const res = await view<string[]>(lp("max_fee_bps"), [], force ? 0 : VIEW_TTL_MS);
    const v = Number(res?.[0]);
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}

export async function fetchBuybackLog(token: string, force = false): Promise<BuybackLog | null> {
  try {
    const res = await view<string[]>(lp("buyback_log"), [token], force ? 0 : VIEW_TTL_MS);
    if (!res || res.length < 6) return null;
    const [runs, quoteTotal, tokensTotal, lastQuote, lastTokens, lastAt] = res.map(Number);
    if (!Number.isFinite(runs) || runs <= 0) return null;
    return { runs, quoteTotal, tokensTotal, lastQuote, lastTokens, lastAt };
  } catch {
    return null;
  }
}

/** A wallet's stake and unclaimed reward for one coin, in whole units. */
export async function fetchPosition(
  owner: string,
  token: string,
  quoteDecimals: number,
  /**
   * Read past the view cache. Set by every caller that has just landed a
   * transaction: the cached answer is the state *before* that transaction, so
   * without this the panel shows the old stake until the TTL expires.
   */
  force = false
): Promise<Position> {
  try {
    // `reward_preview` prices the stream up to now. `position_info` reports the
    // pre-stream accumulator and would show a claimable of zero until some
    // unrelated transaction checkpointed the coin.
    const res = await view<string[]>(lp("reward_preview"), [owner, token], VIEW_TTL_MS, force);
    if (!res || res.length < 2) return { staked: 0, pending: 0, stakedRaw: "0" };
    return {
      staked: Number(res[0]) / TOKEN_DECIMALS_SCALE,
      pending: Number(res[1]) / Math.pow(10, quoteDecimals),
      stakedRaw: String(res[0] ?? "0"),
    };
  } catch {
    return { staked: 0, pending: 0, stakedRaw: "0" };
  }
}

/** One coin's reward stream, in base units of the coin's quote asset. */
export interface StreamState {
  /** Quote base units per second, scaled by 1e12, across all stakers. */
  rate: number;
  /** The stream window the contract runs, in seconds (3600 today). */
  epochSecs: number;
  /** Quote taken in but not yet streamed. */
  pool: number;
  /** Minutes of stream left at the current rate, 0 when it is not running. */
  minutesLeft: number;
  /** Lifetime quote claimed from this stream. */
  paid: number;
  /** Lifetime quote routed into this stream. */
  routed: number;
  /** Whole tokens the coin needs staked in total before the stream runs. */
  minStakeTokens: number;
  /** True when the coin has enough stake behind it for the stream to run. */
  live: boolean;
}

/**
 * The contract's own stream figures. `stream_state` returns total stake, the
 * unstreamed pool, the scaled rate, the stream window, the accumulator and what
 * has been paid out; the epoch length and the minimum are read too so the page
 * never has to hard-code either.
 */
export async function fetchStreamState(
  token: string,
  quoteDecimals: number,
  totalRewarded: number,
  force = false
): Promise<StreamState | null> {
  try {
    const [res, minStakeRaw] = await Promise.all([
      view<string[]>(lp("stream_state"), [token], VIEW_TTL_MS, force),
      view<string[]>(lp("min_stake"), [], VIEW_TTL_MS, force),
    ]);
    if (!res || res.length < 6) return null;
    const scale = Math.pow(10, quoteDecimals);
    const totalStaked = Number(res[0]) || 0;
    const poolBase = Number(res[1]) || 0;
    const rate = Number(res[2]) || 0;
    const epochSecs = Number(res[3]) || 0;
    const paid = Number(res[5]) || 0;
    const minStake = Number(minStakeRaw?.[0] ?? 0) || 0;
    // Divide before scaling (`poolBase * 1e12` is past 2^53) and round rather than
    // ceil: the copy says "about", and ceil turned a just-arrived fee into 61m.
    const minutesLeft = rate > 0 ? Math.round((poolBase / rate) * 1e12 / 60) : 0;
    return {
      rate,
      epochSecs,
      pool: poolBase / scale,
      minutesLeft,
      paid: paid / scale,
      routed: totalRewarded,
      minStakeTokens: minStake / TOKEN_DECIMALS_SCALE,
      live: totalStaked > 0 && totalStaked >= minStake,
    };
  } catch {
    return null;
  }
}

// ============================================================
// Chat
// ============================================================

export async function fetchChatMessages(token: string): Promise<ChatMessage[]> {
  try {
    const countRes = await view<string[]>(
      fn("onchain_chat", "get_message_count"),
      [token],
      VIEW_TTL_MS
    );
    const count = Number(countRes?.[0] ?? 0);
    if (!count) return [];

    const out: ChatMessage[] = [];
    for (let i = 0; i < count; i++) {
      try {
        const res = await view<string[]>(
          fn("onchain_chat", "get_message"),
          [token, String(i)],
          VIEW_TTL_MS
        );
        if (!res || res.length < 3) continue;
        out.push({
          sender: addr(String(res[0])),
          content: String(res[1]),
          timestamp: Number(res[2]),
        });
      } catch {
        // skip a missing message
      }
    }
    return out;
  } catch {
    return [];
  }
}

// ============================================================
// On-chain index (fullnode) — the PRIMARY source
// ============================================================

/**
 * The contract now writes a per-coin index on every buy and sell, and three
 * view functions expose it. They are served by the fullnode, which does not
 * rate-limit — unlike the hosted indexer, whose 429s (25k compute units / 300s
 * / IP) are why the trade list, the holders tab and the chart used to blink on
 * and off. So these reads are the PRIMARY source, and the indexer is kept only
 * as a fallback for coins that predate the on-chain index.
 *
 * The views answer empty/zero for a coin created before the index existed, so
 * "empty" alone cannot mean "old": an empty `recent_trades` only marks a coin
 * as pre-index when its curve also reports trades (see
 * {@link onChainIndexPredates}).
 */

/** One fill from `recent_trades`; the view returns them oldest first. */
export interface OnChainTrade {
  trader: string;
  isBuy: boolean;
  /** Token base units that moved. */
  tokenAmount: number;
  /** Quote base units that moved. */
  quoteAmount: number;
  /** Same value/unit `coin_curve` returns (quote base units per whole token). */
  price: number;
  /** The price as the raw decimal text the view returned, for BigInt maths. */
  priceRaw: string;
  /** Unix seconds. */
  timestamp: number;
}

/** A `u64`/`address` scalar as the REST layer serialised it, normalised to text. */
const asScalar = (v: unknown): string => {
  const s = String(v ?? "0");
  return s === "null" || s === "undefined" || s === "" ? "0" : s;
};

/**
 * Parallel `recent_trades` columns → rows. Shared by the individual view and
 * `coin_page`, which returns the same columns for the same coin.
 */
function decodeOnChainTrades(
  traders: string[] | undefined,
  buys: unknown[] | undefined,
  amounts: string[] | undefined,
  quotes: string[] | undefined,
  prices: string[] | undefined,
  stamps: string[] | undefined
): OnChainTrade[] {
  const n = Math.min(
    traders?.length ?? 0,
    buys?.length ?? 0,
    amounts?.length ?? 0,
    quotes?.length ?? 0,
    prices?.length ?? 0,
    stamps?.length ?? 0
  );
  const rows: OnChainTrade[] = [];
  for (let i = 0; i < n; i++) {
    rows.push({
      trader: addr(asScalar(traders?.[i])),
      isBuy: buys?.[i] === true || asScalar(buys?.[i]) === "true",
      tokenAmount: Number(asScalar(amounts?.[i])) || 0,
      quoteAmount: Number(asScalar(quotes?.[i])) || 0,
      price: Number(asScalar(prices?.[i])) || 0,
      priceRaw: asScalar(prices?.[i]),
      timestamp: Number(asScalar(stamps?.[i])) || 0,
    });
  }
  return rows;
}

/**
 * The last `limit` fills from `recent_trades`, oldest first.
 *
 * Returns `[]` when the coin has nothing in the index, and `null` when the view
 * could not be read at all — the two are deliberately different, because only
 * the first (combined with the curve's trade count) says anything about whether
 * the coin predates the index.
 */
export async function fetchRecentTradesOnChain(
  token: string,
  limit = 100,
  force = false
): Promise<OnChainTrade[] | null> {
  try {
    const res = await view<unknown[]>(
      lp("recent_trades"),
      [token, String(limit)],
      VIEW_TTL_MS,
      force
    );
    if (!res || res.length < 6) return [];
    const [traders, buys, amounts, quotes, prices, stamps] = res as [
      string[],
      unknown[],
      string[],
      string[],
      string[],
      string[]
    ];
    return decodeOnChainTrades(traders, buys, amounts, quotes, prices, stamps);
  } catch {
    return null;
  }
}

/** How many distinct holders the coin has on chain. `null` when unreadable. */
export async function fetchHolderCountOnChain(
  token: string,
  force = false
): Promise<number | null> {
  try {
    const res = await view<string[]>(lp("holder_count"), [token], VIEW_TTL_MS, force);
    return Number(res?.[0] ?? 0) || 0;
  } catch {
    return null;
  }
}

/**
 * Parallel `holders_page` columns → rows. Shared by the individual view and
 * `coin_page`, which returns the same columns for the same coin.
 */
function decodeHoldersColumns(
  addrs: string[] | undefined,
  amounts: string[] | undefined
): Array<{ address: string; amount: number }> {
  const n = Math.min(addrs?.length ?? 0, amounts?.length ?? 0);
  const out: Array<{ address: string; amount: number }> = [];
  for (let i = 0; i < n; i++) {
    out.push({
      address: addr(asScalar(addrs?.[i])),
      amount: Number(asScalar(amounts?.[i])) || 0,
    });
  }
  return out;
}

/**
 * Up to `limit` holders from `holders_page`, in token base units.
 *
 * Amounts are live (read from the exact balance table), so they are what the
 * leaderboard shows — never reconstructed from trades. `null` when the view
 * could not be read; `[]` when the coin has no holders in the index.
 */
export async function fetchHoldersPageOnChain(
  token: string,
  start = 0,
  limit = 100,
  force = false
): Promise<Array<{ address: string; amount: number }> | null> {
  try {
    const res = await view<unknown[]>(
      lp("holders_page"),
      [token, String(start), String(limit)],
      VIEW_TTL_MS,
      force
    );
    if (!res || res.length < 2) return [];
    const [addrs, amounts] = res as [string[], string[]];
    return decodeHoldersColumns(addrs, amounts);
  } catch {
    return null;
  }
}

/**
 * The live curve head: current price and trade count, straight from
 * `coin_curve`. `tradeCount` is what tells a genuinely empty coin apart from
 * one that predates the on-chain index; `price` pins the chart's "now" point.
 */
export async function fetchOnChainCurveHead(
  token: string,
  force = false
): Promise<{ price: number; priceRaw: string; tradeCount: number } | null> {
  try {
    const [res, params] = await Promise.all([
      view<string[]>(lp("coin_curve"), [token], VIEW_TTL_MS, force),
      fetchCurveParams(token),
    ]);
    if (!res || res.length < 5) return null;
    // Priced from the curve's own reserves, not from `coin_curve`'s price: that
    // one is rounded down to a whole base unit, which on a 6-decimal quote is
    // 16% of the value and pinned the chart's live point to a wrong number. The
    // view's price stays as the fallback for a coin whose params read failed.
    const tokensSold = Number(asScalar(res[2])) || 0;
    const raised = Number(asScalar(res[1])) || 0;
    const now = params ? reservesNow(params.vq0, params.vt0, raised, tokensSold) : null;
    return {
      price: (now ? priceBaseAt(now.vq, now.vt) : 0) || Number(res[0]) || 0,
      priceRaw: asScalar(res[0]),
      tradeCount: Number(res[4]) || 0,
    };
  } catch {
    return null;
  }
}

/**
 * True when a coin predates the on-chain index — the index has no rows for it
 * but its curve reports trades, so the history lives only in the indexer.
 *
 * An unreadable view counts as "predates", so a caller falls back to the
 * indexer rather than showing a false empty state. When the curve's trade count
 * is 0 the coin genuinely never traded and the honest empty state is correct.
 */
function onChainIndexPredates(
  rows: unknown[] | null,
  tradeCount: number | null
): boolean {
  if (rows === null) return true;
  if (rows.length > 0) return false;
  return (tradeCount ?? 0) > 0;
}

/** One on-chain fill → a `Trade` row, formatted exactly like the indexer path. */
function onChainTradeToTrade(token: string, r: OnChainTrade, i: number): Trade {
  return {
    id: `oc-${r.timestamp}-${i}-${r.trader}`,
    trader: r.trader,
    tokenAddress: token,
    type: r.isBuy ? "buy" : "sell",
    /** Base units, the same unit the indexer path reports. */
    amount: r.tokenAmount,
    /**
     * The fill's own price, in the unit `coin_curve` reports but without its
     * round-down to a whole base unit. On a 6-decimal quote that round-down
     * turned a true 4.771 into 4, so every row of the table showed the same
     * number and a stablecoin pair's price looked frozen.
     */
    price: priceBaseFromAmounts(r.quoteAmount, r.tokenAmount) || r.price,
    timestamp: r.timestamp,
    transactionHash: "",
  };
}

/**
 * Bucket the on-chain fills into the chart series exactly as the replay path
 * does: keep the last fill per bucket, then pin one live point at "now" from
 * the current price so the line reaches the present even when nothing has
 * traded for a while.
 */
function buildSeriesFromOnChain(
  trades: OnChainTrade[],
  head: { price: number; priceRaw: string } | null,
  quoteDecimals: number,
  timeframe: Timeframe
): MarketPoint[] {
  const secs = TIMEFRAME_SECS[timeframe];
  const now = Math.floor(Date.now() / 1000);
  /** The bucket `now` falls in: still open, so it is drawn fill by fill. */
  const openBucket = Math.floor(now / secs) * secs;
  const buckets = new Map<number, MarketPoint>();
  const live: MarketPoint[] = [];

  for (const r of trades) {
    if (!r.timestamp) continue;
    const bucket = Math.floor(r.timestamp / secs) * secs;
    // Priced from the fill's own amounts: the curve's own view rounds the price
    // to a whole base unit, which on a 6-decimal quote flattened the line.
    const price = priceBaseFromAmounts(r.quoteAmount, r.tokenAmount) || r.price;
    const mcap = marketCapOf(price, quoteDecimals);
    if (bucket === openBucket) {
      // Two buys inside the same five minutes are two steps on this line, not
      // one: collapsing them made a coin that was actively trading look as if
      // nothing had happened since the bucket opened. Every closed bucket keeps
      // its close, which is what a bucket is for.
      live.push({ time: r.timestamp, price, mcap });
    } else {
      // Keep the last fill in the bucket: the line shows where it closed.
      buckets.set(bucket, { time: bucket, price, mcap });
    }
  }

  const points = [...buckets.values(), ...live].sort((a, b) => a.time - b.time);

  if (head && head.price > 0) {
    const last = points[points.length - 1];
    // Pinned at the moment it was read, not at the bucket's start: the live
    // price is now's price, and stamping it at the bucket start drew the
    // present before the fills that led to it.
    if (!last || now > last.time) {
      points.push({
        time: now,
        price: head.price,
        mcap: marketCapOf(head.price, quoteDecimals),
      });
    }
  }

  // A line needs two points; with a single fill, hold the price flat to now.
  if (points.length === 1) {
    points.unshift({ ...points[0], time: points[0].time - secs });
  }
  return points;
}

/**
 * The change over a window, measured from the coin's own fills.
 *
 * The chain keeps no historic price, so the price that stood when the window
 * opened is the one the last fill before it traded at. A coin younger than the
 * window has no such fill, and then the reference is the price it opened at.
 *
 * `seconds` is what the number actually covers and `exact` says which of the
 * two cases this was, so a caller can label a young coin's move for what it is
 * instead of passing a few minutes off as a day's trading.
 */
export interface WindowChange {
  pct: number;
  seconds: number;
  exact: boolean;
}

export async function fetchWindowChange(
  token: string,
  openingPrice: number,
  nowPrice: number,
  createdAt = 0,
  windowSecs = 86_400,
  quoteDecimals = 8,
  force = false
): Promise<WindowChange | null> {
  if (!(nowPrice > 0)) return null;
  const now = Math.floor(Date.now() / 1000);
  const cutoff = now - windowSecs;
  const fills = await fetchRecentTradesOnChain(token, 60, force);
  if (fills === null) return null;

  const before = fills
    .filter((f) => f.timestamp > 0 && f.timestamp <= cutoff)
    .map((f) => ({
      t: f.timestamp,
      // A fill's own price is quote BASE units per whole token, while
      // `nowPrice` (from the curve's reserves) is whole quote units. Comparing
      // them without this division read every traded coin as 10^8 down
      // ("24h -100.0%") instead of the few percent it actually moved.
      p: pricePerToken(priceBaseFromAmounts(f.quoteAmount, f.tokenAmount) || f.price, quoteDecimals),
    }))
    .filter((f) => f.p > 0)
    .sort((a, b) => a.t - b.t);
  if (before.length) {
    const ref = before[before.length - 1];
    return { pct: changePct(ref.p, nowPrice), seconds: now - cutoff, exact: true };
  }
  if (!(openingPrice > 0)) return null;
  return {
    pct: changePct(openingPrice, nowPrice),
    seconds: createdAt > 0 ? Math.max(0, now - createdAt) : 0,
    exact: false,
  };
}

/**
 * The 24h change for a whole page of coins, from ONE read.
 *
 * `fetchWindowChange` above asks the node for one coin's fills, which is one
 * billed call per row: twenty rows cost twenty calls for a single column. The
 * contract answers the same question for a list now, returning one flat table
 * where every row carries the coin it belongs to. The arithmetic below is
 * deliberately identical to the single-coin version, including the fallback to
 * the coin's opening price when it is younger than the window.
 */
export interface WindowChangeQuery {
  address: string;
  openingPrice: number;
  price: number;
  createdAt?: number;
  quoteDecimals?: number;
}

export async function fetchWindowChanges(
  coins: WindowChangeQuery[],
  windowSecs = 86_400,
  force = false
): Promise<Record<string, WindowChange>> {
  const live = coins.filter((c) => c.price > 0);
  if (!live.length) return {};
  const addresses = live.map((c) => c.address);

  let res: unknown[] | null = null;
  try {
    res = await view<unknown[]>(
      lp("recent_trades_batch"),
      [addresses, "60"],
      VIEW_TTL_MS,
      force
    );
  } catch {
    // A failed read draws no change at all; it never invents a number.
    return {};
  }
  if (!res || res.length < 7) return {};

  const [coinCol, traders, buys, amounts, quotes, prices, stamps] = res as [
    string[],
    string[],
    unknown[],
    string[],
    string[],
    string[],
    string[]
  ];

  // The flat table keeps each coin's fills together and in the chain's own
  // order (oldest to newest inside the window), so grouping by the coin it
  // carries restores exactly what one call per coin used to return.
  const rowsByCoin = new Map<string, number[]>();
  const rows = Math.min(coinCol?.length ?? 0, traders?.length ?? 0);
  for (let i = 0; i < rows; i++) {
    const coin = addr(String(coinCol[i]));
    const list = rowsByCoin.get(coin);
    if (list) list.push(i);
    else rowsByCoin.set(coin, [i]);
  }

  const now = Math.floor(Date.now() / 1000);
  const cutoff = now - windowSecs;
  const out: Record<string, WindowChange> = {};

  for (const c of live) {
    const idx = rowsByCoin.get(addr(c.address));
    if (idx?.length) {
      const fills = decodeOnChainTrades(
        idx.map((i) => traders[i]),
        idx.map((i) => buys[i]),
        idx.map((i) => amounts[i]),
        idx.map((i) => quotes[i]),
        idx.map((i) => prices[i]),
        idx.map((i) => stamps[i])
      );
      const scale = c.quoteDecimals ?? 8;
      const before = fills
        .filter((f) => f.timestamp > 0 && f.timestamp <= cutoff)
        .map((f) => ({
          t: f.timestamp,
          p: pricePerToken(
            priceBaseFromAmounts(f.quoteAmount, f.tokenAmount) || f.price,
            scale
          ),
        }))
        .filter((f) => f.p > 0)
        .sort((a, b) => a.t - b.t);
      if (before.length) {
        const ref = before[before.length - 1];
        out[c.address] = { pct: changePct(ref.p, c.price), seconds: now - cutoff, exact: true };
        continue;
      }
    }
    if (!(c.openingPrice > 0)) continue;
    const createdAt = c.createdAt ?? 0;
    out[c.address] = {
      pct: changePct(c.openingPrice, c.price),
      seconds: createdAt > 0 ? Math.max(0, now - createdAt) : 0,
      exact: false,
    };
  }
  return out;
}

/**
 * Each coin's fee destination, in ONE read.
 *
 * Same story as the change column: the board prints a tag per row and used to
 * pay one call per row for it. The batch answers a list, in the order asked, and
 * marks an address that is not a coin with 255 — that row simply shows no tag.
 */
export async function fetchFeeModes(
  tokens: string[],
  force = false
): Promise<Record<string, number>> {
  if (!tokens.length) return {};
  try {
    const res = await view<[string, string[]]>(
      lp("fee_modes"),
      [tokens],
      VIEW_TTL_MS,
      force
    );
    if (!res || res.length < 2) return {};
    const modes = hexBytesToNumbers(res[0]);
    const out: Record<string, number> = {};
    tokens.forEach((t, i) => {
      const m = modes[i];
      if (typeof m === "number" && m !== 255) out[t] = m;
    });
    return out;
  } catch {
    return {};
  }
}

// ============================================================
// Indexer-backed reads
// ============================================================
/**
 * Trades for a coin, from indexed fungible-asset activity.
 *
 * These rows carry the traded amount but no price. The contract emits a price on
 * every trade, but the hosted indexer dropped its `events` table, so there is no
 * stored series to read. What we can do is replay the curve: the amounts are
 * real, and the pricing formula is deterministic, so every trade's price is
 * recovered rather than guessed (see lib/curve.ts).
 *
 * Rows that are not a buy or a sell on our own module are dropped rather than
 * mislabelled as a trade.
 */

/** Three-state outcome of an indexer-backed read, for the UI to render. */
export interface ReadMeta {
  /** Served from cache past its TTL — real data, but possibly behind. */
  stale: boolean;
  /** No value and no cache: the indexer could not be read right now. */
  unavailable: boolean;
}

/** A read plus its indexer health, so a caller can tell empty from unread. */
export interface Indexed<T> extends ReadMeta {
  value: T;
}

interface RawActivity {
  id: string;
  version: number;
  owner: string;
  amount: number;
  fn: string;
  time: number;
}

/** Every activity row for a coin, oldest first, including the create/dev-buy. */
async function fetchRawActivities(
  token: string,
  limit: number,
  force = false
): Promise<{ rows: RawActivity[] } & ReadMeta> {
  const res = await queryIndexerResult<{
    fungible_asset_activities: Array<{
      transaction_version: number;
      event_index: number;
      owner_address: string;
      amount: string;
      entry_function_id_str: string;
      transaction_timestamp: string;
    }>;
  }>(
    `query GetActivities($assetType: String!, $limit: Int!) {
      fungible_asset_activities(
        where: { asset_type: { _eq: $assetType } }
        order_by: { transaction_version: asc }
        limit: $limit
      ) {
        transaction_version event_index owner_address amount
        entry_function_id_str transaction_timestamp
      }
    }`,
    { assetType: token, limit },
    15_000,
    force
  );

  const rows = (res.data?.fungible_asset_activities ?? []).map((r) => ({
    id: `${r.transaction_version}_${r.event_index}`,
    version: r.transaction_version,
    owner: r.owner_address ?? "",
    amount: Number(r.amount) || 0,
    fn: r.entry_function_id_str ?? "",
    time: parseIndexerTime(r.transaction_timestamp),
  }));

  return { rows, stale: res.stale, unavailable: res.unavailable };
}

/** Price per activity id, replayed from the curve. Empty when the coin is
 *  unknown to the contract (an old test coin, say). */
async function replayPrices(
  token: string,
  rows: Array<{ id: string; amount: number; fn: string }>,
  known?: { vq0: bigint; vt0: bigint } | null
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  // Reserves already in hand (from `coin_page`) are used first, so a fallback
  // replay does not cost a second `curve_params` view.
  const params = known ?? (await fetchCurveParams(token));
  if (!params || !rows.length) return out;
  const states = replayCurve(
    params.vq0,
    params.vt0,
    rows.map((r) => ({ amount: r.amount, isBuy: !r.fn.includes("::sell") }))
  );
  rows.forEach((r, i) => {
    const s = states[i + 1];
    if (s) out.set(r.id, priceBaseAt(s.vq, s.vt));
  });
  return out;
}

/** The live curve head a page read pins the chart's "now" point to. */
interface CurveHead {
  /** Quote base units per whole token, worked out from the reserves. */
  price: number;
  /** The same price as the contract's view returned it: rounded to a whole base
   *  unit. Kept for reference only, never for display. */
  priceRaw: string;
  tradeCount: number;
}

/** Reserves at launch, for replaying the curve when a coin predates the index. */
interface CurveParams {
  vq0: bigint;
  vt0: bigint;
}

/**
 * Trades plus indexer health, from on-chain rows already read.
 *
 * Shared by {@link fetchTradesResult} (which reads `recent_trades` itself) and
 * {@link fetchCoinPage} (which gets the same rows from `coin_page`) so the
 * on-chain path and the indexer fallback live in exactly one place.
 */
async function tradesResultFrom(
  token: string,
  onChain: OnChainTrade[] | null,
  head: CurveHead | null,
  params: CurveParams | null,
  limit: number,
  force: boolean
): Promise<Indexed<Trade[]>> {
  if (onChain && onChain.length > 0) {
    // The view is oldest first; the table shows newest first.
    const value = onChain
      .slice()
      .reverse()
      .slice(0, limit)
      .map((r, i) => onChainTradeToTrade(token, r, i));
    return { value, stale: false, unavailable: false };
  }
  // Nothing in the index and the curve has never traded: honest empty state.
  if (!onChainIndexPredates(onChain, head?.tradeCount ?? null)) {
    return { value: [], stale: false, unavailable: false };
  }

  // FALLBACK — a coin that predates the index (or an unreadable view path):
  // the existing indexer read, unchanged.
  //
  // Full history, not just the newest rows: the replay has to start at launch
  // or every price after the first missed trade is wrong.
  const { rows, stale, unavailable } = await fetchRawActivities(token, 500, force);
  const prices = await replayPrices(token, rows, params);

  const value = rows
    .map((r) => {
      const type: Trade["type"] = r.fn.includes("::buy")
        ? "buy"
        : r.fn.includes("::sell")
        ? "sell"
        : "transfer";
      return {
        id: r.id,
        trader: r.owner,
        tokenAddress: token,
        type,
        amount: r.amount,
        price: prices.get(r.id) ?? 0,
        timestamp: r.time,
        transactionHash: String(r.version),
      } as Trade;
    })
    .filter((t) => t.type === "buy" || t.type === "sell")
    .slice(-limit)
    .reverse();

  return { value, stale, unavailable };
}

/**
 * Market-cap series plus indexer health, from on-chain rows already read.
 *
 * Shared by {@link fetchMarketSeriesResult} and {@link fetchCoinPage}.
 */
async function seriesResultFrom(
  token: string,
  onChain: OnChainTrade[] | null,
  head: CurveHead | null,
  params: CurveParams | null,
  quoteDecimals: number,
  timeframe: Timeframe,
  force: boolean,
  /** When the coin was created, so a never-traded coin's line starts there. */
  createdAt = 0
): Promise<Indexed<MarketPoint[]>> {
  if (onChain && onChain.length > 0) {
    return {
      value: buildSeriesFromOnChain(onChain, head, quoteDecimals, timeframe),
      stale: false,
      unavailable: false,
    };
  }
  // No fills and the curve has never traded. That is a FLAT CHART, not a missing
  // one: with nothing bought the price has never left the opening reserves, so
  // the market cap really has held one number since creation. This used to
  // answer empty, and the page then drew nothing but "No trades yet" over an
  // empty box on a coin somebody had just launched.
  if (!onChainIndexPredates(onChain, head?.tradeCount ?? null)) {
    return {
      value: openingFlatSeries(
        params?.vq0 ?? 0n,
        params?.vt0 ?? 0n,
        quoteDecimals,
        TIMEFRAME_SECS[timeframe],
        Math.floor(Date.now() / 1000),
        createdAt
      ),
      stale: false,
      unavailable: false,
    };
  }

  // FALLBACK — the existing replay-from-indexer path, unchanged.
  const { rows, stale, unavailable } = await fetchRawActivities(token, 500, force);
  if (!rows.length) return { value: [], stale, unavailable };
  const p = params ?? (await fetchCurveParams(token));
  if (!p) return { value: [], stale, unavailable };

  const states = replayCurve(
    p.vq0,
    p.vt0,
    rows.map((r) => ({ amount: r.amount, isBuy: !r.fn.includes("::sell") }))
  );

  const secs = TIMEFRAME_SECS[timeframe];
  const buckets = new Map<number, MarketPoint>();
  rows.forEach((r, i) => {
    const s = states[i + 1];
    if (!s) return;
    const bucket = Math.floor(r.time / secs) * secs;
    const price = priceBaseAt(s.vq, s.vt);
    // Keep the last fill in the bucket: the line shows where it closed.
    buckets.set(bucket, { time: bucket, price, mcap: marketCapOf(price, quoteDecimals) });
  });

  const live = states[states.length - 1];
  const nowBucket = Math.floor(Date.now() / 1000 / secs) * secs;
  if (live) {
    const price = priceBaseAt(live.vq, live.vt);
    buckets.set(nowBucket, {
      time: nowBucket,
      price,
      mcap: marketCapOf(price, quoteDecimals),
    });
  }

  const points = [...buckets.values()].sort((a, b) => a.time - b.time);
  // A line needs two points; with a single fill, hold the price flat to now.
  if (points.length === 1) {
    points.unshift({ ...points[0], time: points[0].time - secs });
  }
  return { value: points, stale, unavailable };
}

/**
 * Trades plus indexer health. The plain `fetchTrades` wraps this so existing
 * callers keep their `Trade[]`; the trade page uses the richer form to tell an
 * empty coin apart from an indexer it could not read.
 */
export async function fetchTradesResult(
  token: string,
  limit = 200,
  force = false
): Promise<Indexed<Trade[]>> {
  // PRIMARY — the on-chain trade index, served by the fullnode (no rate limit).
  const [onChain, head] = await Promise.all([
    fetchRecentTradesOnChain(token, 100, force),
    fetchOnChainCurveHead(token, force),
  ]);
  return tradesResultFrom(token, onChain, head, null, limit, force);
}

export async function fetchTrades(token: string, limit = 200): Promise<Trade[]> {
  return (await fetchTradesResult(token, limit)).value;
}

/** Curve reserves at launch, straight from the contract. */
export async function fetchCurveParams(
  token: string
): Promise<{ vq0: bigint; vt0: bigint } | null> {
  try {
    const res = await view<string[]>(lp("curve_params"), [token], VIEW_TTL_MS);
    if (!res || res.length < 2) return null;
    return { vq0: BigInt(res[0]), vt0: BigInt(res[1]) };
  } catch {
    return null;
  }
}

export interface MarketPoint {
  /** Unix seconds, bucketed to the selected timeframe. */
  time: number;
  /** Quote base units per whole token. */
  price: number;
  /** Whole quote units, priced against the fixed 1B supply. */
  mcap: number;
}

/**
 * Market-cap history for the chart, rebuilt from the coin's own trades, plus
 * the indexer health of that read. `fetchMarketSeries` wraps this so existing
 * callers keep their `MarketPoint[]`.
 *
 * The curve is replayed over every activity, then the results are bucketed to
 * the chosen timeframe keeping the last price in each bucket — a line through
 * real fills. The final point is always the live state, so the line reaches
 * "now" even when nothing has traded for a while.
 */
export async function fetchMarketSeriesResult(
  token: string,
  quoteDecimals: number,
  timeframe: Timeframe,
  force = false
): Promise<Indexed<MarketPoint[]>> {
  // PRIMARY — the series from the on-chain trade index, plus a live "now" point.
  const [onChain, head] = await Promise.all([
    fetchRecentTradesOnChain(token, 100, force),
    fetchOnChainCurveHead(token, force),
  ]);
  return seriesResultFrom(token, onChain, head, null, quoteDecimals, timeframe, force, 0);
}

export async function fetchMarketSeries(
  token: string,
  quoteDecimals: number,
  timeframe: Timeframe
): Promise<MarketPoint[]> {
  return (await fetchMarketSeriesResult(token, quoteDecimals, timeframe)).value;
}

/**
 * Every balance a wallet holds, keyed by asset type, in base units.
 *
 * One indexer call covers APT, USDC and any coin, which is what the trade
 * panel needs: the quote balance sizes a buy, the token balance sizes a sell.
 * APT is reported as `0x1::aptos_coin::AptosCoin` here but the contract names
 * it `0xa`, so both spellings are indexed to the same key.
 */
export async function fetchWalletBalances(
  owner: string
): Promise<Record<string, number>> {
  const data = await queryIndexer<{
    current_fungible_asset_balances: Array<{
      asset_type: string;
      amount: string;
    }>;
  }>(
    `query Balances($owner: String!) {
      current_fungible_asset_balances(
        where: { owner_address: { _eq: $owner }, amount: { _gt: "0" } }
        limit: 100
      ) {
        asset_type
        amount
      }
    }`,
    { owner },
    30_000
  );

  const out: Record<string, number> = {};
  for (const r of data?.current_fungible_asset_balances ?? []) {
    const key = normalizeAssetType(r.asset_type);
    out[key] = (out[key] ?? 0) + (Number(r.amount) || 0);
  }
  return out;
}

/** Collapse the several ways the same asset gets spelled into one key. */
export function normalizeAssetType(asset: string): string {
  const a = (asset ?? "").toLowerCase();
  if (a === "0xa" || a === "0x1::aptos_coin::aptoscoin") {
    return "0x1::aptos_coin::aptoscoin";
  }
  return a;
}

/** Balance of one asset in whole units, or 0 when the wallet holds none. */
export function balanceOf(
  balances: Record<string, number>,
  quoteId: number,
  quoteMeta: string,
  decimals: number
): number {
  const key =
    quoteId === 1 ? "0x1::aptos_coin::aptoscoin" : normalizeAssetType(quoteMeta);
  return (balances[key] ?? 0) / Math.pow(10, decimals);
}

// ============================================================
// On-chain balances (fullnode) — authoritative, immediate
// ============================================================

/**
 * A wallet's balance of one asset, read straight from the fullnode, in base
 * units.
 *
 * The indexer is eventually consistent: it trails the chain by seconds and its
 * GraphQL query fails intermittently. Sizing an order from its numbers left the
 * % buttons silently dead, because `spendable` fell to 0 whenever the query
 * failed. The fullnode answers immediately and authoritatively.
 *
 * APT is read through `coin::balance<AptosCoin>`; every fungible asset — USDC,
 * and a coin's own token — through
 * `primary_fungible_store::balance<Metadata>(owner, metadata)`.
 *
 * Returns null when the read fails, so a caller can keep its previous value
 * rather than overwrite a good number with a zero.
 */
export async function fetchOnChainBalanceBaseUnits(
  owner: string,
  metadata: string,
  force = false
): Promise<number | null> {
  const meta = (metadata ?? "").toLowerCase();
  try {
    let res: string[];
    if (meta === APT_FA || meta === "0x1::aptos_coin::aptoscoin") {
      res = await viewTyped<string[]>(
        "0x1::coin::balance",
        ["0x1::aptos_coin::AptosCoin"],
        [owner],
        VIEW_TTL_MS,
        force
      );
    } else {
      res = await viewTyped<string[]>(
        "0x1::primary_fungible_store::balance",
        ["0x1::fungible_asset::Metadata"],
        [owner, metadata],
        VIEW_TTL_MS,
        force
      );
    }
    const n = Number(res?.[0] ?? 0);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/**
 * Several of a wallet's balances at once, keyed the same way
 * `fetchWalletBalances` keys them, so `balanceOf` reads either source without
 * change. Assets whose read failed are omitted, never zeroed.
 */
export async function fetchOnChainWalletBalances(
  owner: string,
  targets: Array<{ key: string; metadata: string }>,
  force = false
): Promise<Record<string, number>> {
  const results = await Promise.all(
    targets.map(async (t) => ({
      key: t.key,
      value: await fetchOnChainBalanceBaseUnits(owner, t.metadata, force),
    }))
  );
  const out: Record<string, number> = {};
  for (const r of results) {
    if (r.value !== null) out[r.key] = r.value;
  }
  return out;
}


/** One wallet's balance of a coin, from the indexed FA balances. */
export interface Holder {
  address: string;
  /** Whole tokens. */
  amount: number;
  /** Fraction of all tokens held by listed wallets, 0..1. */
  share: number;
}

/**
 * Holders plus indexer health, from on-chain rows already read.
 *
 * Shared by {@link fetchHoldersResult} and {@link fetchCoinPage}. `count` is the
 * reported holder total when the caller has it (`holder_count`); `coin_page`
 * passes the page length, the same number for an empty page.
 */
async function holdersResultFrom(
  token: string,
  page: Array<{ address: string; amount: number }> | null,
  count: number | null,
  head: CurveHead | null,
  limit: number,
  force: boolean
): Promise<Indexed<Holder[]>> {
  if (page && page.length > 0) {
    // Share is of the listed balances, exactly as the indexer path computed it.
    const total = page.reduce((s, h) => s + h.amount, 0);
    const value: Holder[] = page
      .map((h) => ({
        address: h.address,
        amount: h.amount / TOKEN_DECIMALS_SCALE,
        share: total > 0 ? h.amount / total : 0,
      }))
      // Largest first, so the leaderboard reads top-down.
      .sort((a, b) => b.amount - a.amount);
    return { value, stale: false, unavailable: false };
  }

  // The index has no holders for this coin. With no trades either it genuinely
  // has none; a coin with trades the index does not know predates it.
  if ((count ?? 0) === 0 && !onChainIndexPredates(page, head?.tradeCount ?? null)) {
    return { value: [], stale: false, unavailable: false };
  }

  // FALLBACK — the existing indexer read, unchanged.
  const res = await queryIndexerResult<{
    current_fungible_asset_balances: Array<{
      owner_address: string;
      amount: string;
    }>;
  }>(
    `query Holders($t: String!, $limit: Int!) {
      current_fungible_asset_balances(
        where: { asset_type: { _eq: $t }, amount: { _gt: "0" } }
        order_by: { amount: desc }
        limit: $limit
      ) {
        owner_address
        amount
      }
    }`,
    { t: token, limit },
    12_000,
    force
  );

  const rows = res.data?.current_fungible_asset_balances ?? [];

  const total = rows.reduce((s, r) => s + (Number(r.amount) || 0), 0);
  const value = rows.map((r) => ({
    address: r.owner_address,
    amount: (Number(r.amount) || 0) / TOKEN_DECIMALS_SCALE,
    share: total > 0 ? (Number(r.amount) || 0) / total : 0,
  }));

  return { value, stale: res.stale, unavailable: res.unavailable };
}

/**
 * Who holds a coin, largest first, plus the indexer health of that read.
 * `fetchHolders` wraps this so existing callers keep their `Holder[]`.
 *
 * Reads `current_fungible_asset_balances`, which the indexer still serves.
 * Note the staking pool address appears here too: tokens staked there are
 * still owned by the staker, they are just held by the pool.
 */
export async function fetchHoldersResult(
  token: string,
  limit = 100,
  force = false
): Promise<Indexed<Holder[]>> {
  // PRIMARY — the on-chain holder index, served by the fullnode (no rate limit).
  const [count, page, head] = await Promise.all([
    fetchHolderCountOnChain(token, force),
    fetchHoldersPageOnChain(token, 0, 100, force),
    fetchOnChainCurveHead(token, force),
  ]);
  return holdersResultFrom(token, page, count, head, limit, force);
}

export async function fetchHolders(token: string, limit = 100): Promise<Holder[]> {
  return (await fetchHoldersResult(token, limit)).value;
}

// ============================================================
// Aggregate page reads — one view call per page section
// ============================================================
//
// The node rate-limits anonymous callers per IP-origin at 25,000 compute units
// per 300s, shared across EVERY call the page makes — so a page that reads ten
// views per refresh burns the whole budget and then every read fails together.
// `coin_page` and `wallet_page` fold those reads into one call each: the whole
// trade page refresh is the coin page, the wallet page and the min-buy read.
//
// Caching note: a `view` failure throws and is never cached. The trade page must
// therefore keep the last good data and keep showing its "retrying" state when a
// read 429s — it must NOT clear state on a failed read (the caller's `read()`
// settle leaves every previously-set value in place; see the token page).

/**
 * A wallet's balances from a single `wallet_page` call: its APT balance, then
 * its balance of each metadata in `metas`, in the order given.
 *
 * Returns the SAME `Record<string, number>` shape the separate balance reads
 * returned — amounts in BASE units, keyed the way `balanceOf` and the trade
 * panel read them (APT as `0x1::aptos_coin::aptoscoin`, each meta via
 * `normalizeAssetType`). Base units, not whole units: the caller divides by the
 * asset's own decimals (APT 8, USDC and tokens 6), exactly as before, so no
 * consumer of the map changes. A metadata the wallet has no store for reads 0.
 */
export async function fetchWalletPage(
  owner: string,
  metas: string[],
  force = false
): Promise<Record<string, number>> {
  // `wallet_page(owner, metas)` takes exactly two arguments, the second a
  // `vector<address>` — so it goes in as one nested array element, which the
  // node accepts and the view cache keys on.
  const res = await view<unknown[]>(
    lp("wallet_page"),
    [owner, metas] as unknown as string[],
    VIEW_TTL_MS,
    force
  );
  const metaBalances = (res?.[1] as unknown[]) ?? [];
  const aptKey = "0x1::aptos_coin::aptoscoin";
  const out: Record<string, number> = {};
  // APT always comes back, and is keyed as `balanceOf` expects.
  out[aptKey] = Number(asScalar(res?.[0])) || 0;
  metas.forEach((m, i) => {
    const key = normalizeAssetType(m);
    // A meta that normalises to APT (`0xa`) is already covered by `apt_balance`;
    // never overwrite it with the FA-store read, which is 0 for it.
    if (key === aptKey) return;
    out[key] = Number(asScalar(metaBalances[i])) || 0;
  });
  return out;
}

/** Everything the trade page shows for one coin, decoded from one `coin_page` call. */
export interface CoinPage {
  /** The decoded coin — `null` when the address is not a coin (the read still answered). */
  coin: CoinDetail | null;
  /** Holders for the leaderboard, plus the health of the read. */
  holders: Indexed<Holder[]>;
  /** Recent trades, plus the health of the read. */
  trades: Indexed<Trade[]>;
  /** Market-cap series for the requested timeframe, plus the health of the read. */
  series: Indexed<MarketPoint[]>;
}

/**
 * The whole trade page for one coin, from a single `coin_page` call.
 *
 * Replaces the separate coin-detail, holders, trades, curve-params and series
 * reads. The view never aborts — it answers empty for an unknown address — and
 * returns the packed info/curve rows byte-identical to `all_coin_info` /
 * `all_coin_curves` plus the `holders_page` and `recent_trades` columns, so the
 * SAME decoders (`decodeInfo` / `decodeCurve`) and the SAME indexer fallback
 * apply. On a coin the on-chain index does not know — empty index but a curve
 * that reports trades — the trades, holders and series fall back to the indexer
 * exactly as the individual reads did; the curve reserves arrive in the same
 * call, so the replay costs no extra `curve_params` view.
 *
 * A thrown error means the read itself failed (rate limit, network): the caller
 * keeps its last good values and says it is retrying. `coin === null` with no
 * throw means the read answered and the address simply is not a coin.
 */
export async function fetchCoinPage(
  token: string,
  holderLimit = 100,
  tradeLimit = 100,
  timeframe: Timeframe = "5m",
  force = false
): Promise<CoinPage> {
  const res = await view<unknown[]>(
    lp("coin_page"),
    [token, String(holderLimit), String(tradeLimit)],
    VIEW_TTL_MS,
    force
  );

  const empty: CoinPage = {
    coin: null,
    holders: { value: [], stale: false, unavailable: false },
    trades: { value: [], stale: false, unavailable: false },
    series: { value: [], stale: false, unavailable: false },
  };
  if (!res || res.length < 16) return empty;

  // SIXTEEN values: info, curve, virtual_quote, virtual_token, curve_tokens,
  // pool_tokens, migrated, holder addrs, holder amounts, then the six
  // recent_trades columns (traders, is_buy, tokens, quote, price, ts), then the
  // coin's own fee_bps as the 16th and last value.
  const [
    infoBlobs, curveBlobs,
    virtualQuoteRaw, virtualTokenRaw, , , ,
    holderAddrs, holderAmounts,
    traders, buys, tokens, quotes, prices, stamps,
    feeBpsRaw,
  ] = res as [
    unknown, unknown, string, string, string, string, boolean,
    string[], string[], string[], unknown[], string[], string[], string[], string[],
    string
  ];

  const infoRow = packedInfoRow(infoBlobs);
  const decoded = infoRow ? decodeInfo(infoRow) : null;
  // The read answered; there is simply no coin at this address.
  if (!decoded) return empty;

  const curveRow = packedCurveRow(curveBlobs);
  const c = (curveRow ? decodeCurve(curveRow) : null) ?? ZERO_CURVE;
  // The head the chart pins to "now", in the same units `coin_curve` returns.
  // The price comes from the curve's reserves rather than from the price column
  // of the same row, because that column is rounded down to a whole base unit:
  // on a 6-decimal quote the true 4.771 arrives as 4, which is 16% low and made
  // every chart point on a stablecoin pair land on the same number.
  const headNow = reservesNow(
    BigInt(String(virtualQuoteRaw ?? "0")),
    BigInt(String(virtualTokenRaw ?? "0")),
    c.quoteRaised,
    c.tokensSold
  );
  const head: CurveHead | null = curveRow
    ? {
        price: priceBaseAt(headNow.vq, headNow.vt) || c.currentPrice,
        priceRaw: String(curveRow[0] ?? "0"),
        tradeCount: c.tradeCount,
      }
    : null;

  // The coin's own fee, the 16th value `coin_page` returns.
  const feeBps = Number(feeBpsRaw) || 0;
  const item = buildItem(token, decoded, c, feeBps);
  const scale = quoteScale(decoded.quote, decoded.quoteMeta);
  const now = Math.floor(Date.now() / 1000);
  const ageSecs = Math.max(0, now - decoded.createdAt);
  const inWindow = ageSecs <= 2;

  const coin: CoinDetail = {
    ...item,
    description: decoded.description,
    website: decoded.website,
    twitter: decoded.twitter,
    telegram: decoded.telegram,
    createdAt: decoded.createdAt,
    currentSupply: c.tokensSold / TOKEN_DECIMALS_SCALE,
    quoteRaised: c.quoteRaised / scale,
    aptRaised: c.quoteRaised / scale,
    /** Whole tokens the curve will sell before it is sold out. */
    curveTokens: CURVE_TOKENS,
    inLaunchWindow: inWindow,
    // The real fee on a buy right now: the coin's OWN fee plus the anti-snipe
    // surcharge, which falls to zero once the coin is 3s old.
    effectiveBuyFeeBps: feeBps + antiSnipeBps(ageSecs),
    // The chain's own split of the coin's fee: platform a flat 30% of the fee, the
    // remainder to the coin's chosen destination.
    platformFeeBps: platformBpsFor(feeBps),
    destinationFeeBps: destinationBpsFor(feeBps),
    graduated: item.migrated,
    // Filled just below once graduation is known, so a non-graduated coin
    // spends no view call on the pool.
    pool: null,
  };

  // A graduated coin trades against a pool inside the contract. Read its
  // reserves and price in this same refresh so the page shows the pool state
  // instead of a finished curve. Only a graduated coin pays for these reads.
  if (coin.graduated) {
    coin.pool = await fetchPoolState(token, coin.quoteDecimals);
  }

  // Curve reserves (`curve_params[0..1]`) come in the same response, so a
  // pre-index coin's fallback replay needs no extra `curve_params` view.
  const params: CurveParams = {
    vq0: BigInt(String(res[2] ?? "0")),
    vt0: BigInt(String(res[3] ?? "0")),
  };

  const onChainTrades = decodeOnChainTrades(traders, buys, tokens, quotes, prices, stamps);
  const onChainHolders = decodeHoldersColumns(holderAddrs, holderAmounts);

  const [trades, holders, series] = await Promise.all([
    tradesResultFrom(token, onChainTrades, head, params, tradeLimit, force),
    // `coin_page` returns the `holders_page` columns, so the page length is the
    // holder total here (equal to `holder_count` whenever the page is empty).
    holdersResultFrom(token, onChainHolders, onChainHolders.length, head, holderLimit, force),
    seriesResultFrom(
      token,
      onChainTrades,
      head,
      params,
      coin.quoteDecimals,
      timeframe,
      force,
      decoded.createdAt
    ),
  ]);

  return { coin, holders, trades, series };
}

/**
 * Candles need prices, and no available data source exposes them:
 * `fungible_asset_activities` rows carry no price and the indexer's `events`
 * table is gone. Returns empty rather than fabricating history.
 */
export async function fetchCandles(token: string): Promise<Candle[]> {
  const trades = (await fetchTrades(token, 500)).filter((t) => t.price > 0);
  if (!trades.length) return [];

  const bucketMs = 60 * 60 * 1000;
  const buckets = new Map<number, Candle>();
  for (const t of trades) {
    const bucket = Math.floor((t.timestamp * 1000) / bucketMs) * bucketMs;
    const cur = buckets.get(bucket);
    const p = t.price;
    if (!cur) {
      buckets.set(bucket, {
        time: Math.floor(bucket / 1000),
        open: p, high: p, low: p, close: p,
        volume: t.amount,
      });
    } else {
      cur.high = Math.max(cur.high, p);
      cur.low = Math.min(cur.low, p);
      cur.close = p;
      cur.volume += t.amount;
    }
  }
  return [...buckets.values()].sort((a, b) => a.time - b.time);
}

export async function fetchUserHoldings(owner: string): Promise<string[]> {
  const data = await queryIndexer<{
    current_fungible_asset_balances: Array<{ asset_type: string; amount: string }>;
  }>(
    `query GetHoldings($owner: String!) {
      current_fungible_asset_balances(
        where: { owner_address: { _eq: $owner } }
        order_by: { last_transaction_timestamp: desc }
      ) { asset_type amount }
    }`,
    { owner },
    10_000
  );

  const rows = data?.current_fungible_asset_balances ?? [];
  const launchpad = await fetchAllCoinAddresses();
  const set = new Set(launchpad.map((a) => a.toLowerCase()));
  return rows
    .filter((r) => set.has((r.asset_type ?? "").toLowerCase()))
    .map((r) => r.asset_type);
}

export async function fetchCreatedCoins(creator: string): Promise<CoinListItem[]> {
  const all = await fetchAllCoins();
  return all.filter((c) => c.creator.toLowerCase() === creator.toLowerCase());
}

export async function fetchHeldCoins(owner: string): Promise<CoinListItem[]> {
  const [holdings, all] = await Promise.all([
    fetchUserHoldings(owner),
    fetchAllCoins(),
  ]);
  const byAddr = new Map(all.map((c) => [c.address.toLowerCase(), c]));
  return holdings
    .map((h) => byAddr.get(h.toLowerCase()))
    .filter((c): c is CoinListItem => Boolean(c));
}

/** Coins a wallet has staked, with the pending reward in whole quote units. */
export async function fetchStakedCoins(
  owner: string
): Promise<{ coin: CoinListItem; position: Position }[]> {
  const all = await fetchAllCoins();
  const mine = all.filter((c) => c.totalStaked > 0);
  const out: { coin: CoinListItem; position: Position }[] = [];
  for (const coin of mine) {
    const position = await fetchPosition(owner, coin.address, coin.quoteDecimals);
    if (position.staked > 0 || position.pending > 0) out.push({ coin, position });
  }
  return out;
}

export async function fetchCreatorFees(
  owner: string
): Promise<{ token: CoinListItem; amount: number }[]> {
  const all = await fetchAllCoinsFast();
  return all
    .filter((c) => c.creator.toLowerCase() === owner.toLowerCase())
    .map((c) => ({ token: c, amount: c.creatorFees ?? 0 }));
}

export async function fetchHistory(owner: string): Promise<Transaction[]> {
  const data = await queryIndexer<{
    fungible_asset_activities: Array<{
      transaction_version: number;
      asset_type: string;
      amount: string;
      entry_function_id_str: string;
      transaction_timestamp: string;
    }>;
  }>(
    `query GetTxns($owner: String!, $pkg: String!) {
      fungible_asset_activities(
        where: {
          owner_address: { _eq: $owner }
          entry_function_id_str: { _ilike: $pkg }
        }
        order_by: { transaction_timestamp: desc }
        limit: 50
      ) {
        transaction_version asset_type amount
        entry_function_id_str transaction_timestamp
      }
    }`,
    { owner, pkg: `%${CONTRACT_ADDRESS}%` },
    10_000
  );

  const rows = data?.fungible_asset_activities ?? [];
  return rows.map((r) => {
    const f = r.entry_function_id_str ?? "";
    const type: Transaction["type"] = f.includes("buy")
      ? "buy"
      : f.includes("sell")
      ? "sell"
      : f.includes("create_coin")
      ? "create"
      : f.includes("send_message")
      ? "chat"
      : "claim";
    return {
      hash: String(r.transaction_version),
      type,
      tokenAddress: r.asset_type,
      amount: Number(r.amount) || 0,
      timestamp: new Date(r.transaction_timestamp).getTime() / 1000,
      success: true,
    };
  });
}

// ============================================================
// Formatting
// ============================================================

export function formatCurrency(value: number): string {
  if (!isFinite(value)) return "$0.00";
  if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `$${(value / 1_000).toFixed(1)}K`;
  return `$${value.toFixed(2)}`;
}

export function formatNumber(value: number): string {
  if (!isFinite(value)) return "0";
  // Billions before millions: a coin's whole 1B supply otherwise printed as
  // "1000.0M", which reads as a different number at a glance.
  if (Math.abs(value) >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  // Curve maths divides u64s, so raw values arrive carrying float dust like
  // 1.902210000000002. Round to 6 significant digits, then drop the zeros.
  return String(Number(value.toPrecision(6)));
}

export function formatPrice(price: number, reference: number = price): string {
  // Four significant digits at a precision fixed by the COIN's price, so every
  // row of that coin is the same width (see `priceDecimals`). A price that
  // could not be read prints `—`; the token is not being called worthless.
  return formatPriceAt(price, priceDecimals(reference));
}

/**
 * A market cap in dollars: `$9,708`, `$1.20M`, `$3.40B`. One convention, used
 * by every market-cap display so the board, the coin page, the chart axis and
 * the wallet views all agree.
 */
export function formatUsd(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "$0";
  if (value >= 1_000_000_000) return `$${(value / 1_000_000_000).toFixed(2)}B`;
  if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
  return `$${Math.round(value).toLocaleString("en-US")}`;
}

/**
 * A price in dollars, to the cent.
 *
 * Deliberately not `formatUsd`: that rounds to whole dollars, which is right for
 * a market cap in the millions and wrong for a price of $0.82, which it prints
 * as "$1". A price the user compares against an exchange needs the cents.
 */
export function formatUsdPrice(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "n/a";
  return `$${value.toFixed(2)}`;
}

/**
 * A coin's market cap in USD. Quote id 1 is APT (see QUOTE_ASSETS), so only an
 * APT-quoted market cap needs converting; a USDC-quoted market cap is already in
 * dollars and is returned untouched.
 */
export function marketCapUsd(
  quoteId: number,
  quoteMarketCap: number,
  aptUsd: number
): number {
  return quoteId === 1 ? quoteMarketCap * aptUsd : quoteMarketCap;
}

/**
 * Kept exported from here because every existing caller imports it from this
 * module; the implementation lives in `./time` so a module that only needs it
 * does not have to import all of this one.
 */
export { parseIndexerTime };

export function timeAgo(timestamp: number): string {
  if (!timestamp) return "—";
  const seconds = Math.floor(Date.now() / 1000 - timestamp);
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

export function formatAddress(address: string): string {
  if (!address) return "";
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}
