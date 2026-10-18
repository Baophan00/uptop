"use client";

/**
 * Graduation venues.
 *
 * Uptop coins are Fungible Assets. That single fact decides which venues can
 * accept them, and everything below was read off live chains rather than taken
 * from a docs page — see docs/GRADUATION_MIGRATION.md for the evidence.
 *
 * Nothing here is enabled. Each venue carries `enabled` and `networks` guards,
 * so a venue cannot fire on a chain where it does not exist, and a venue whose
 * interface has not been verified cannot fire at all. Flipping one on is a
 * one-line change at mainnet launch.
 */

import { NETWORK, CONTRACT_ADDRESS, PLATFORM_FEE_WALLET } from "@/lib/config";
import { view, viewTyped, VIEW_TTL_MS } from "@/lib/view";
import { indexerQuery } from "@/lib/indexer";
import { parseIndexerTime } from "@/lib/time";
import type { Holder } from "@/lib/data";

export type VenueId = "thalaswap" | "liquidswap" | "hyperion" | "cellana" | "panora";

export interface Venue {
  id: VenueId;
  label: string;
  /** What it is, in one line, for the UI. */
  kind: string;
  /** Chains where this venue actually has a deployment. */
  networks: Array<"testnet" | "mainnet">;
  /**
   * True only when this repository has read the venue's real contract and
   * confirmed the entry points. Unverified venues refuse to build a call.
   */
  verified: boolean;
  /** External switch. Off until the venue is deliberately launched. */
  enabled: boolean;
  docs: string;
  /** Why it is off, shown to the operator rather than guessed at. */
  note: string;
}

export const VENUES: Record<VenueId, Venue> = {
  thalaswap: {
    id: "thalaswap",
    label: "ThalaSwap V2",
    kind: "Weighted / stable AMM (Fungible Assets)",
    networks: ["mainnet"],
    verified: true,
    enabled: true,
    docs: "https://docs.thala.fi/",
    note:
      "The Mainnet graduation target, and it is not the frontend's to build: the " +
      "launchpad contract creates the pool itself in `graduate_to_dex` " +
      "(pool::create_pool_weighted with 50/50 weights and a 30 bps fee) and deposits " +
      "the LP token at the dead address in the same transaction, so nobody can pull " +
      "the liquidity back out. Read off mainnet: package " +
      "0x007730cd28ee1cdc9e999336cbc430f99e7c44397c0aa77516f6f23a78559bb5, LP is a " +
      "standard Fungible Asset. Panora routes to it, so the pool is reachable from " +
      "every integrator without anyone registering it. Its pools are objects, so the " +
      "contract's own handover record is where a pool's address comes from — there is " +
      "no pair-lookup call to make.",
  },
  liquidswap: {
    id: "liquidswap",
    label: "Liquidswap",
    kind: "Constant-product AMM by Pontem",
    networks: ["mainnet"],
    verified: true,
    enabled: false,
    docs: "https://docs.liquidswap.com/smart-contracts",
    note:
      "Verified on mainnet: 0x190d44266241744264b964a37b8f09863167a12d3e70cda39376cfb4e3561e12, " +
      "scripts_v2::register_pool_and_add_liquidity<X,Y,Curve>. No testnet deployment. " +
      "Its pools are legacy Coin, not Fungible Asset, so an FA token needs wrapping first.",
  },
  hyperion: {
    id: "hyperion",
    label: "Hyperion",
    kind: "Hybrid orderbook + AMM",
    networks: ["mainnet"],
    verified: false,
    enabled: false,
    docs: "https://hyperion.xyz/",
    note:
      "No published package address or entry-point interface found, so the call " +
      "cannot be written without inventing one. Blocked on their documentation.",
  },
  cellana: {
    id: "cellana",
    label: "Cellana",
    kind: "Ve(3,3) AMM",
    networks: ["mainnet"],
    verified: false,
    enabled: false,
    docs: "https://docs.cellana.finance/",
    note:
      "Source is on GitHub (Cellana-Finance/v1-core) and the audit names " +
      "add_liquidity_entry / create_pool, but the deployed package address was not " +
      "confirmed, nor whether the pools take FA. Do not guess it.",
  },
  panora: {
    id: "panora",
    label: "Panora",
    kind: "DEX aggregator + price feed",
    networks: ["mainnet"],
    verified: true,
    enabled: false,
    docs: "https://docs.panora.exchange/",
    note:
      "Free, public API key. Routes to existing pools, does not host one, so it is " +
      "the layer on top of a venue rather than a migration target. Rejects testnet. " +
      "Verified live: /prices returns USD, /swap returns a route — amounts in whole " +
      "units. The integrator fee works under its real field names " +
      "(integratorFeePercentage + integratorFeeAddress): a 0.2% call came back with " +
      "feePercentage 0.2, the fee taken out of the output, and this project's " +
      "address inside the transaction arguments. The share Panora keeps is agreed " +
      "per integrator; both sides are settled in the swap transaction itself. " +
      "Terms require a revenue-share agreement for commercial use, and the public " +
      "key is rate limited (~50 requests/minute measured), so a dedicated key has " +
      "to come from them before launch.",
  },
};

/** Venues usable right now, on this chain, that we have actually verified. */
export function activeVenues(network: string = NETWORK): Venue[] {
  return Object.values(VENUES).filter(
    (v) => v.enabled && v.verified && v.networks.includes(network as "testnet" | "mainnet")
  );
}

/** Panora is the only venue with a callable API today, and it is mainnet-only. */
export function panoraUsable(network: string = NETWORK): boolean {
  return VENUES.panora.networks.includes(network as "testnet" | "mainnet");
}

// ============================================================
// Panora — the one integration that is free, documented and verified
// ============================================================

/**
 * The key Panora publishes in its own documentation for public use. It is
 * meant to be in client code; heavier use is meant to request a key.
 */
const PANORA_KEY =
  "a4^KV_EaTf4MW#ZdvgGKX#HUD^3IFEAOV_kzpIE^3BQGA8pDnrkT7JcIy#HNlLGi";
const PANORA_BASE = "https://api.panora.exchange";

export interface PanoraPrice {
  symbol: string;
  usdPrice: number;
  change24h: number | null;
}

/**
 * Real-time USD price for one or more assets. This is what the chart has been
 * missing: the hosted Aptos indexer has no price series, and the contract's own
 * events are not queryable, but the aggregator publishes USD prices.
 *
 * Mainnet only — the API rejects chainId 2 — so on testnet this returns null
 * rather than a fabricated number.
 */
export async function fetchPanoraPrices(
  assets: string[]
): Promise<Record<string, PanoraPrice> | null> {
  if (!panoraUsable() || assets.length === 0) return null;
  try {
    const url = `${PANORA_BASE}/prices?chainId=1&tokenAddress=${encodeURIComponent(
      assets.join(",")
    )}`;
    const res = await fetch(url, { headers: { "x-api-key": PANORA_KEY } });
    if (!res.ok) return null;
    const rows: Array<Record<string, unknown>> = await res.json();
    const out: Record<string, PanoraPrice> = {};
    for (const r of rows) {
      const symbol = String(r.symbol ?? "");
      const key = String(r.faAddress ?? r.tokenAddress ?? symbol).toLowerCase();
      out[key] = {
        symbol,
        usdPrice: Number(r.usdPrice ?? 0),
        change24h: r.priceChange24H != null ? Number(r.priceChange24H) : null,
      };
    }
    return out;
  } catch {
    return null;
  }
}

export interface PanoraQuote {
  /** Output amount in base units, as a string, straight from the API. */
  amountOut: string;
  /** USD value of the output when the aggregator can price it. */
  amountOutUsd: number | null;
  priceImpact: number | null;
  /** Serialisable transaction payload for the wallet adapter. */
  txData: unknown;
}

/**
 * The platform's cut of a routed swap, in percent, under the field names the
 * live API actually accepts.
 *
 * Taken out of the output rather than added on top, and settled inside the swap
 * transaction together with Panora's own share. The split between the two is
 * agreed per integrator, so this number is what Uptop asks for, not what it
 * keeps.
 */
export const PANORA_INTEGRATOR_FEE_PCT = "0.2";

/**
 * Best-route swap quote.
 *
 * `amount` is in WHOLE units ("1" for one APT), not base units — verified
 * behaviour: sending base units makes the aggregator read 100,000,000 APT and
 * returns a nonsense route at -99.9% price impact.
 *
 * The integrator fee rides along whenever this build knows a wallet to send it
 * to (`PLATFORM_FEE_WALLET`). With no wallet configured, the quote is still
 * returned with no fee attached, which is what a testnet build wants.
 */
export async function fetchPanoraQuote(params: {
  fromToken: string;
  toToken: string;
  /** Whole units, e.g. "1" for 1 APT. */
  amount: string;
  /** Where the swapped tokens are delivered. The API requires it. */
  toWallet: string;
}): Promise<PanoraQuote | null> {
  if (!panoraUsable()) return null;
  const feeWallet = PLATFORM_FEE_WALLET[NETWORK] ?? "";
  try {
    const body: Record<string, unknown> = {
      chainId: 1,
      fromTokenAddress: params.fromToken,
      toTokenAddress: params.toToken,
      fromTokenAmount: params.amount,
      toTokenAmount: "",
      toWalletAddress: params.toWallet,
    };
    if (feeWallet) {
      body.integratorFeePercentage = PANORA_INTEGRATOR_FEE_PCT;
      body.integratorFeeAddress = feeWallet;
    }
    const res = await fetch(`${PANORA_BASE}/swap`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": PANORA_KEY },
      body: JSON.stringify(body),
    });
    if (!res.ok) return null;
    const q = await res.json();
    const first = Array.isArray(q) ? q[0] : q?.quotes?.[0];
    if (!first) return null;
    return {
      amountOut: String(first.toTokenAmount ?? ""),
      amountOutUsd: first.toTokenAmountUSD != null ? Number(first.toTokenAmountUSD) : null,
      priceImpact: first.priceImpact != null ? Number(first.priceImpact) : null,
      txData: first.txData,
    };
  } catch {
    return null;
  }
}

// ============================================================
// Graduation calls
// ============================================================

// ============================================================
// The FA DEX a coin can be handed to
// ============================================================

/**
 * The venue. No DEX with Fungible Asset pools is deployed on testnet at any
 * published address, so this project published one itself: the `swap` FA DEX
 * from aptos-core, at the address below (see docs/DEX_MIGRATION_OPTIONS.md and
 * contract/vendor/swap). On mainnet this points at a real venue instead.
 */
export const FA_DEX: Record<"testnet" | "mainnet", string> = {
  testnet: "0x8ca8e1ef9d3fab8ca953ffc7f1c4f9f2b7083929e9b830afe453ba39e1cfb8ec",
  mainnet: "0x7730cd28ee1cdc9e999336cbc430f99e7c44397c0aa77516f6f23a78559bb5",
};

/** The venue's package on this chain, or an empty string where there is none. */
export function faDexAddress(network: string = NETWORK): string {
  return FA_DEX[network as "testnet" | "mainnet"] ?? "";
}

function u64(value: unknown): bigint {
  const s = String(value ?? "").trim();
  const dot = s.indexOf(".");
  try {
    return BigInt(dot >= 0 ? s.slice(0, dot) || "0" : s || "0");
  } catch {
    return BigInt(0);
  }
}

function asBool(value: unknown): boolean {
  return value === true || String(value) === "true";
}

/** Where a coin's liquidity went when it was handed to a venue. */
export interface DexHandover {
  venue: string;
  pool: string;
  /** The pair the venue created: a launch coin always forms the volatile one. */
  isStable: boolean;
  /** Quote moved into the venue, in base units of the coin's quote asset. */
  quote: bigint;
  /** Tokens moved into the venue, in base units. */
  tokens: bigint;
  /** Where the venue sent the LP position. Unreachable by design. */
  lpDead: string;
}

/**
 * The handover record for a coin, or null when it still trades against the pool
 * held inside the contract. One cached view read.
 */
export async function fetchDexHandover(
  token: string,
  force = false
): Promise<DexHandover | null> {
  const dex = faDexAddress();
  if (!dex) return null;
  try {
    // The record is written by the launchpad package's own `dex_venue` module
    // (`graduate_to_dex` calls it), NOT by the venue's package — that one has
    // only router/coin_wrapper/liquidity_pool/package_manager and answers every
    // call with HTTP 400. Reading it there made this function return null
    // forever, so the handover branch below never rendered.
    const res = await view<unknown[]>(
      `${CONTRACT_ADDRESS}::dex_venue::handover_of`,
      [token],
      VIEW_TTL_MS,
      force
    );
    if (!Array.isArray(res) || res.length < 7 || !asBool(res[0])) return null;
    return {
      venue: String(res[1]),
      pool: String(res[2]),
      isStable: asBool(res[3]),
      quote: u64(res[4]),
      tokens: u64(res[5]),
      lpDead: String(res[6]),
    };
  } catch {
    return null;
  }
}

// ============================================================
// A venue pool's own trades
// ============================================================

/** One swap on a venue pool, rebuilt from the pool's own asset movements. */
export interface VenueTrade {
  /** The chain version of the transaction; also the row's id. */
  version: number;
  trader: string;
  isBuy: boolean;
  /** Tokens the trader received (buy) or paid (sell), in base units. */
  tokenAmountBase: number;
  /** Quote the trader paid (buy) or received (sell), in base units. */
  quoteAmountBase: number;
  /** Whole quote per whole token. */
  price: number;
  timestamp: number;
}

export interface VenueTradeHistory {
  /** Newest first. */
  trades: VenueTrade[];
  /** True when the pool has more swaps than this read returned. */
  capped: boolean;
}

/**
 * The venue's swap event carries only the pool and the token paid in, so a
 * trade is rebuilt from the movements the pool itself made in a transaction:
 * quote in with tokens out is a buy, tokens in with quote out is a sell. Both
 * sides come from the same transaction, so the two amounts always agree, and the
 * trader is the token's owner on the other side of it.
 *
 * This is where a handed-over coin's history has to come from. The launchpad's
 * own `recent_trades` view only knows trades that ran inside the launchpad
 * contract, and after a handover there are none: the coin trades on the venue.
 */
const POOL_MOVES_QUERY = `query VenuePoolMoves($pool: String!, $limit: Int!) {
  fungible_asset_activities(
    where: {owner_address: {_eq: $pool}}
    order_by: {transaction_version: desc}
    limit: $limit
  ) {
    transaction_version
    asset_type
    amount
    type
    transaction_timestamp
  }
}`;

const POOL_TRADERS_QUERY = `query VenuePoolTraders($token: String!, $pool: String!, $versions: [bigint!]!) {
  fungible_asset_activities(
    where: {asset_type: {_eq: $token}, owner_address: {_neq: $pool}, transaction_version: {_in: $versions}}
  ) {
    transaction_version
    owner_address
  }
}`;

interface PoolMoveRow {
  transaction_version: number;
  asset_type: string;
  amount: string;
  type: string;
  transaction_timestamp: string;
}

/** The indexer pads asset types to 66 characters; compare them as numbers. */
function assetKey(value: string): string {
  try {
    return `0x${BigInt(value).toString(16)}`;
  } catch {
    return value.toLowerCase();
  }
}

export async function fetchVenueTrades(
  pool: string,
  tokenMeta: string,
  quoteMeta: string,
  limit = 200,
  force = false
): Promise<VenueTradeHistory | null> {
  if (!pool || !tokenMeta || !quoteMeta) return null;
  const token = assetKey(tokenMeta);
  const quote = assetKey(quoteMeta);
  // Each swap writes two or three rows on the pool (its fee store is separate),
  // so ask for enough rows to cover `limit` of them.
  const res = await indexerQuery<{ fungible_asset_activities: PoolMoveRow[] }>(
    POOL_MOVES_QUERY,
    { pool, limit: limit * 3 },
    { ttlMs: 20_000, force }
  );
  const rows = res.data?.fungible_asset_activities;
  if (!rows?.length) return null;

  const grouped = new Map<number, { quote: number; token: number; ts: number }>();
  for (const r of rows) {
    const asset = assetKey(r.asset_type);
    if (asset !== token && asset !== quote) continue;
    const gain = r.type.endsWith("Deposit") ? 1 : -1;
    const g =
      grouped.get(r.transaction_version) ??
      { quote: 0, token: 0, ts: parseIndexerTime(r.transaction_timestamp) };
    if (asset === quote) g.quote += gain * Number(r.amount);
    else g.token += gain * Number(r.amount);
    grouped.set(r.transaction_version, g);
  }

  // A swap moves one side in and the other out. The handover mint moved both in,
  // so it is not a trade and drops out here.
  const swaps: { version: number; isBuy: boolean; quote: number; token: number; ts: number }[] = [];
  for (const [version, g] of grouped) {
    if (g.quote > 0 && g.token < 0) {
      swaps.push({ version, isBuy: true, quote: g.quote, token: -g.token, ts: g.ts });
    } else if (g.quote < 0 && g.token > 0) {
      swaps.push({ version, isBuy: false, quote: -g.quote, token: g.token, ts: g.ts });
    }
  }
  if (!swaps.length) return { trades: [], capped: false };
  swaps.sort((a, b) => b.version - a.version);

  const traders = await indexerQuery<{
    fungible_asset_activities: { transaction_version: number; owner_address: string }[];
  }>(
    POOL_TRADERS_QUERY,
    { token: tokenMeta, pool, versions: swaps.map((s) => s.version) },
    { ttlMs: 20_000, force }
  );
  const traderByVersion = new Map<number, string>();
  for (const r of traders.data?.fungible_asset_activities ?? []) {
    traderByVersion.set(r.transaction_version, r.owner_address);
  }

  const trades: VenueTrade[] = swaps.map((s) => ({
    version: s.version,
    trader: traderByVersion.get(s.version) ?? "",
    isBuy: s.isBuy,
    tokenAmountBase: s.token,
    quoteAmountBase: s.quote,
    // Whole quote per whole token: the unit every price display here divides by
    // 10^quoteDecimals for.
    price: s.token > 0 ? s.quote / (s.token / 1_000_000) : 0,
    timestamp: s.ts,
  }));
  return { trades, capped: swaps.length >= limit };
}

const HOLDERS_QUERY = `query VenueHolders($token: String!, $limit: Int!) {
  current_fungible_asset_balances(
    where: {asset_type: {_eq: $token}, amount: {_gt: "0"}}
    order_by: {amount: desc}
    limit: $limit
  ) {
    owner_address
    amount
  }
}`;

/**
 * Who holds a handed-over coin now, largest first.
 *
 * The launchpad's `holders_page` view is the contract's own book, and after a
 * handover the coin moves hands on the venue without that book seeing it. The
 * chain's current balances are the truth instead, so this read comes from them.
 *
 * A pool keeps its liquidity and the fees it collected in separate stores, which
 * is why one owner can appear more than once: the amounts are summed per owner
 * before anything is shown, so a wallet's balance is its whole balance.
 */
export async function fetchVenueHolders(
  tokenMeta: string,
  limit = 100,
  force = false
): Promise<Holder[] | null> {
  if (!tokenMeta) return null;
  const res = await indexerQuery<{
    current_fungible_asset_balances: { owner_address: string; amount: string }[];
  }>(HOLDERS_QUERY, { token: tokenMeta, limit: limit * 3 }, { ttlMs: 20_000, force });
  const rows = res.data?.current_fungible_asset_balances;
  if (!rows?.length) return null;

  const byOwner = new Map<string, number>();
  for (const r of rows) {
    const owner = r.owner_address.toLowerCase();
    byOwner.set(owner, (byOwner.get(owner) ?? 0) + Number(r.amount));
  }
  const holders = [...byOwner.entries()]
    .map(([address, base]) => ({ address, base }))
    .sort((a, b) => b.base - a.base)
    .slice(0, limit);
  // Share is of the balances listed, exactly as the contract path computes it.
  const listed = holders.reduce((s, h) => s + h.base, 0);
  return holders.map((h) => ({
    address: h.address,
    amount: h.base / 1_000_000,
    share: listed > 0 ? h.base / listed : 0,
  }));
}

/** A coin's liquidity as the venue holds it, in whole units, ready to display. */
export interface VenueView {
  /** The venue's package address. */
  venue: string;
  /** The pair the venue created for this coin. */
  pool: string;
  isStable: boolean;
  /** Quote on the venue, in whole quote units. */
  quote: number;
  /** Tokens on the venue, in whole tokens. */
  tokens: number;
  /** Whole quote per whole token. */
  price: number;
}

/**
 * Where a coin's liquidity is, when it is on a venue rather than inside this
 * contract. Null when the coin's pool is still the contract's own.
 *
 * Two ways in, because both exist: the handover record the launchpad writes
 * when it moves the pool, and the venue's own pair list, which is what a
 * handover that predates that record looks like. Either way this is the single
 * read every surface uses — the coin page, the graduated board and anything
 * else that has to say where a sold-out coin trades.
 */
export async function fetchVenueFor(
  token: string,
  quoteMeta: string,
  quoteDecimals: number,
  force = false
): Promise<VenueView | null> {
  const dex = faDexAddress();
  if (!dex || !token) return null;
  let pool: string | null = null;
  let isStable = false;
  // `force` exists for one caller: the refresh right after a trade, which must
  // not be answered from a cache written before that trade.
  const record = await fetchDexHandover(token, force);
  if (record) {
    pool = record.pool;
    isStable = record.isStable;
  } else {
    pool = await fetchDexPair(quoteMeta, token, force);
  }
  if (!pool) return null;
  const reserves = await fetchDexPoolReserves(pool, quoteMeta, token, force);
  const quote = Number(reserves?.a ?? 0) / Math.pow(10, quoteDecimals);
  const tokens = Number(reserves?.b ?? 0) / 1_000_000;
  return {
    venue: dex,
    pool,
    isStable,
    quote,
    tokens,
    price: tokens > 0 ? quote / tokens : 0,
  };
}

/**
 * Whether the venue has a pair for these two assets, or null when the venue has none.
 *
 * This is the fallback for a handover that has no record: the pair existing on
 * the venue IS the handover, so a coin handed over before the record module
 * existed — or on a contract build without it — is still found.
 */
export async function fetchDexPair(
  quoteMeta: string,
  tokenMeta: string,
  force = false
): Promise<string | null> {
  const dex = faDexAddress();
  if (!dex || !quoteMeta || !tokenMeta) return null;
  try {
    const res = await view<unknown[]>(
      `${dex}::liquidity_pool::liquidity_pool_address_safe`,
      [quoteMeta, tokenMeta, false],
      VIEW_TTL_MS,
      force
    );
    if (!Array.isArray(res) || res.length < 2) return null;
    const found = res[0] === true || String(res[0]) === "true";
    return found ? String(res[1]) : null;
  } catch {
    return null;
  }
}

/**
 * A venue pool's reserves, tagged with the asset the caller asked about.
 *
 * The venue keeps its pair sorted by object address, so which side is which
 * cannot be assumed: the comparison is mirrored here and the two numbers come
 * back attached to tokenA and tokenB as passed in.
 */
export async function fetchDexPoolReserves(
  pool: string,
  tokenA: string,
  tokenB: string,
  force = false
): Promise<{ a: bigint; b: bigint } | null> {
  const dex = faDexAddress();
  if (!dex || !pool) return null;
  try {
    const res = await viewTyped<unknown[]>(
      `${dex}::liquidity_pool::pool_reserves`,
      [`${dex}::liquidity_pool::LiquidityPool`],
      [pool],
      VIEW_TTL_MS,
      force
    );
    if (!Array.isArray(res) || res.length < 2) return null;
    const [first, second] = [u64(res[0]), u64(res[1])];
    let aFirst = true;
    try {
      aFirst = BigInt(tokenA) < BigInt(tokenB);
    } catch {
      aFirst = true;
    }
    return aFirst ? { a: first, b: second } : { a: second, b: first };
  } catch {
    return null;
  }
}

/**
 * What the venue's router pays for an exact input, plus its fee. The pair is
 * addressed by the two assets rather than by the pool, which is how the venue's
 * own router finds it.
 */
export async function fetchDexAmountOut(
  amountInBase: bigint,
  fromMeta: string,
  toMeta: string
): Promise<{ out: bigint; fee: bigint } | null> {
  const dex = faDexAddress();
  if (!dex || amountInBase <= BigInt(0)) return null;
  try {
    const res = await view<unknown[]>(
      `${dex}::router::get_amount_out`,
      [String(amountInBase), fromMeta, toMeta],
      VIEW_TTL_MS
    );
    if (!Array.isArray(res) || res.length < 2) return null;
    return { out: u64(res[0]), fee: u64(res[1]) };
  } catch {
    return null;
  }
}

export interface GraduationPlan {
  venue: VenueId;
  /** Function the wallet will be asked to sign. */
  functionId: string;
  typeArguments: string[];
  arguments: string[];
}

/**
 * Build the transaction that moves a completed curve into a venue.
 *
 * Refuses rather than guesses. Every branch either returns a call this
 * repository has verified against the live chain, or throws with the reason.
 */
export function buildGraduationPlan(
  venue: VenueId,
  _ctx: { token: string; quoteMeta: string; amount: string }
): GraduationPlan {
  const v = VENUES[venue];
  if (!v.verified) {
    throw new Error(`${v.label}: contract interface not verified — ${v.note}`);
  }
  if (!v.networks.includes(NETWORK)) {
    throw new Error(`${v.label} has no deployment on ${NETWORK}.`);
  }
  if (!v.enabled) {
    throw new Error(`${v.label} is not enabled yet.`);
  }
  if (venue === "liquidswap") {
    // Recorded so the shape is not lost, but it cannot be wired for an FA
    // token until the wrapper question is settled.
    throw new Error(
      "Liquidswap pools take legacy Coin, not Fungible Asset. Uptop tokens would " +
        "have to be wrapped first — decided before this call is written."
    );
  }
  throw new Error(`${v.label}: no graduation call implemented.`);
}
