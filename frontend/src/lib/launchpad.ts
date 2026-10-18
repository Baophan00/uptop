"use client";

/**
 * Write layer for the `launchpad` module: create, buy, sell, creator fee
 * claims, and the staker reward pool.
 *
 * Amounts cross this boundary in WHOLE units (APT, USDC, tokens) and are
 * scaled to base units here using the coin's own quote decimals. The previous
 * version assumed 8 decimals everywhere, which is wrong for USDC.
 */

import { useWallet } from "@aptos-labs/wallet-adapter-react";
import { Aptos, AptosConfig, Network } from "@aptos-labs/ts-sdk";
import { useState, useCallback } from "react";
import {
  CONTRACT_ADDRESS,
  MAX_FEE_BPS,
  NETWORK,
  NETWORK_LABEL,
  OCTAS_PER_APT,
  TOKEN_DECIMALS_SCALE,
  quoteAsset,
  quoteAssetByKey,
  quoteAssetByMeta,
  DEFAULT_VENUE_ID,
  APT_FA,
  fn,
  lp,
  FULLNODE_ENDPOINT,
} from "./config";
import { isExpectedNetwork } from "./aptos";
import { coinAddress, randomSalt } from "./coinAddress";
import { view, VIEW_TTL_MS } from "./view";
import { faDexAddress } from "./venues";

const config = new AptosConfig({
  network: NETWORK === "mainnet" ? Network.MAINNET : Network.TESTNET,
  fullnode: FULLNODE_ENDPOINT,
});
const aptos = new Aptos(config);

export interface CreateCoinArgs {
  name: string;
  symbol: string;
  /** Data URI or https URL for the avatar. */
  iconUri: string;
  description?: string;
  website?: string;
  twitter?: string;
  telegram?: string;
  /** 1 = APT, 2 = fungible asset (e.g. USDC). */
  quoteId: number;
  /**
   * Which approved quote asset the coin is priced in, by `key`. Every fungible
   * asset shares quote kind 2, so the kind cannot identify the asset on its
   * own: the key picks the metadata object and the decimals. Falls back to
   * `quoteId` when absent.
   */
  quoteKey?: string;
  /**
   * Where the coin's market goes once its curve sells out: 0 keeps it in this
   * contract's own pool, 1 is ThalaSwap v2, 2 Hyperion. The contract checks the
   * choice against the quote asset's approved row, so a venue the pair may not
   * use is refused on chain rather than trusted from here. Defaults to the DEX
   * pool a graduated coin gets today.
   */
  venue?: number;
  /** Optional dev buy, in WHOLE quote units. */
  devBuy?: number;
  /**
   * Where the coin's share of its fee goes: 0 creator, 1 holders, 2 buyback and
   * burn. Fixed at creation. Defaults to the creator.
   */
  feeMode?: 0 | 1 | 2;
  /**
   * The coin's own total trade fee, in bps, from 0 to MAX_FEE_BPS (0 to 300, i.e.
   * 2%). It is chosen here and frozen with the coin. Required: the contract
   * takes it as the last argument of `create_coin`.
   */
  feeBps: number;
  /**
   * A hosted https URL for the fungible asset's icon field, when this build
   * pinned one. Only a package carrying `create_coin_with_media` accepts it, so
   * the call falls back to the salt entry point without it.
   */
  iconUrl?: string;
}

/** Identifies a coin plus how to scale its quote asset. */
export interface CoinRef {
  token: string;
  /** 1 = APT, 2 = FA. */
  quoteId: number;
  /** FA metadata object; ignored for APT. */
  quoteMeta?: string;
}

function quoteScaleOf(ref: CoinRef): number {
  // A coin names its asset by metadata object, so match on that first: several
  // approved assets share quote kind 2, and the kind alone would hand a coin
  // the wrong decimals.
  const known = ref.quoteMeta
    ? quoteAssetByMeta(ref.quoteMeta)
    : quoteAsset(ref.quoteId);
  if (known) return Math.pow(10, known.decimals);
  // Unknown FA: default to 6 decimals (USDC-like) and say so via the UI.
  return 1_000_000;
}

/**
 * Whether the package this build talks to carries the approved quote list, and
 * with it the graduation venue argument on `create_coin`.
 *
 * Two package shapes are in the wild at once while the new one is rolled out,
 * and the difference is an argument: sending a venue to a package that does not
 * take one fails the whole call. One read answers it, cached for the session,
 * so a single build works against either. A failed read answers `false`: the
 * call then goes out in the shape every published package accepts.
 */
let quoteListOnChain: boolean | null = null;

async function quoteListIsOnChain(): Promise<boolean> {
  if (quoteListOnChain !== null) return quoteListOnChain;
  try {
    const res = await view<unknown[]>(fn("quote_registry", "quote_config"), [APT_FA], 5_000);
    quoteListOnChain = Array.isArray(res) && res.length >= 6;
  } catch {
    quoteListOnChain = false;
  }
  return quoteListOnChain;
}

export function useLaunchpad() {
  const { connected, account, network, signAndSubmitTransaction } = useWallet();
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = useCallback(
    async (
      functionId: `${string}::${string}::${string}`,
      args: (string | number | boolean | bigint)[]
    ) => {
      if (!connected || !account) throw new Error("Wallet not connected");
      // Hard network block: never sign a write from a wallet on another chain.
      // The UI disables its buttons too, but this is the one place every buy,
      // sell, claim and create passes through, so the refusal cannot be skipped
      // by ignoring a banner.
      const chainId = network?.chainId ?? (account as any)?.chainId;
      if (!isExpectedNetwork(network?.name, chainId)) {
        const msg =
          `Petra is on another network. Switch it to Aptos ${NETWORK_LABEL}, then try again. In Petra: Settings, Network, then Aptos ${NETWORK_LABEL}.`;
        setError(msg);
        throw new Error(msg);
      }
      setIsLoading(true);
      setError(null);
      try {
        const res = await signAndSubmitTransaction({
          sender: account.address,
          data: {
            function: functionId,
            functionArguments: args.map((a) => String(a)),
          },
        });
        const committed = await aptos.waitForTransaction({
          transactionHash: res.hash,
        });
        return { hash: res.hash, committed };
      } catch (e: any) {
        const msg = e?.message ?? "Transaction failed";
        setError(msg);
        throw new Error(msg);
      } finally {
        setIsLoading(false);
      }
    },
    [account, connected, network, signAndSubmitTransaction]
  );

  // ----------------------------------------------------------
  // Create
  // ----------------------------------------------------------

  const createCoin = useCallback(
    async (a: CreateCoinArgs) => {
      // The chosen asset decides the metadata object and the decimals. A caller
      // that only passes a kind falls back to the first asset of that kind.
      const q = a.quoteKey ? quoteAssetByKey(a.quoteKey) : quoteAsset(a.quoteId);
      const scale = Math.pow(10, q.decimals);
      // The creator's slider is 0 to 2%; clamp into the contract's own bounds so
      // a bad value can never reach the chain.
      const feeBps = Math.max(0, Math.min(MAX_FEE_BPS, Math.round(a.feeBps)));
      if (!account) throw new Error("Connect a wallet first");
      const salt = randomSalt();
      // The media entry point is the only one that can put a logo into wallets:
      // it takes the hosted URL the create page pinned. Without one, the salt
      // entry point is used exactly as before.
      const hosted = a.iconUrl ?? "";
      // A package that carries the approved quote list also carries the venue
      // entry points: `create_coin_with_venue*`. One read decides it, cached for
      // the session, so this build works against either package shape. Against
      // the older shape the call goes out as it always did and the venue is not
      // sent at all, since that package would not take it.
      const withVenue = await quoteListIsOnChain();
      const entry = withVenue
        ? hosted
          ? "create_coin_with_venue_with_media"
          : "create_coin_with_venue_with_salt"
        : hosted
          ? "create_coin_with_media"
          : "create_coin_with_salt";
      const res = await submit(
        lp(entry),
        [
          a.name,
          a.symbol,
          a.iconUri,
          a.description ?? "",
          a.website ?? "",
          a.twitter ?? "",
          a.telegram ?? "",
          a.quoteId,
          q.meta,
          ...(withVenue ? [a.venue ?? DEFAULT_VENUE_ID] : []),
          Math.floor((a.devBuy ?? 0) * scale),
          a.feeMode ?? 0,
          feeBps,
          salt,
          ...(hosted ? [hosted] : []),
        ]
      );

      // The address is a pure function of (creator, ticker, salt), so it is
      // known here without waiting for the chain to index the coin.
      const tokenAddress = coinAddress(
        account.address.toString(),
        a.symbol,
        salt
      );
      return { hash: res.hash, token: tokenAddress };
    },
    [submit, account]
  );

  // ----------------------------------------------------------
  // Trade
  // ----------------------------------------------------------

  /** `whole` is a whole-quote amount (e.g. 1.5 APT). */
  const buy = useCallback(
    (ref: CoinRef, whole: number) =>
      submit(lp("buy"), [ref.token, Math.floor(whole * quoteScaleOf(ref))]),
    [submit]
  );

  /**
   * Buy and stake in one transaction.
   *
   * The tokens a buy delivers are staked rather than left in the wallet, so the
   * buyer is a staker by the time the fee their own trade feeds is booked.
   * `minTokensOut` is the same floor `buyWithMin` takes; 0 means none.
   */
  const buyAndStake = useCallback(
    (ref: CoinRef, whole: number, minTokensOut = 0) =>
      submit(lp("buy_and_stake"), [
        ref.token,
        Math.floor(whole * quoteScaleOf(ref)),
        Math.floor(minTokensOut),
      ]),
    [submit]
  );

  /** `whole` is a whole-token amount (e.g. 250 tokens). */
  const sell = useCallback(
    (ref: CoinRef, whole: number) =>
      submit(lp("sell"), [
        ref.token,
        Math.floor(whole * TOKEN_DECIMALS_SCALE),
      ]),
    [submit]
  );

  /**
   * A buy with a floor on the tokens received.
   *
   * `whole` is a whole-quote amount and `minTokensOut` the least the buyer will
   * accept, in whole tokens. The contract's `buy_with_min` reverts the whole
   * transaction when the curve would deliver less — the price is set by the
   * curve and moved by whoever trades first, so without this the on-screen
   * quote protects nobody. `buy` is unchanged and still carries no floor.
   */
  const buyWithMin = useCallback(
    (ref: CoinRef, whole: number, minTokensOut: number) =>
      submit(lp("buy_with_min"), [
        ref.token,
        Math.floor(whole * quoteScaleOf(ref)),
        Math.floor(minTokensOut * TOKEN_DECIMALS_SCALE),
      ]),
    [submit]
  );

  /** A sell with a floor on the quote received; `minQuoteOut` is whole quote. */
  const sellWithMin = useCallback(
    (ref: CoinRef, whole: number, minQuoteOut: number) =>
      submit(lp("sell_with_min"), [
        ref.token,
        Math.floor(whole * TOKEN_DECIMALS_SCALE),
        Math.floor(minQuoteOut * quoteScaleOf(ref)),
      ]),
    [submit]
  );

  /**
   * A trade against the venue a graduated coin was handed to.
   *
   * A handed-over coin has no pool left in this contract, so its trades go to
   * the venue's own router instead: the input is taken, the output is delivered
   * to the trader and nothing else is chosen, exactly as `buy` and `sell` work
   * here. `whole` is a whole amount of the asset being sold and `minOut` the
   * least the trader will accept, in whole units of the asset bought, or null
   * for no floor. The pair is always the volatile one: that is the only kind a
   * launch coin forms.
   */
  const swapOnVenue = useCallback(
    async (
      ref: CoinRef,
      side: "buy" | "sell",
      whole: number,
      minOut: number | null
    ) => {
      const dex = faDexAddress();
      if (!dex) {
        throw new Error("No venue is configured on this network yet.");
      }
      if (!account) throw new Error("Connect a wallet first");
      const quote = ref.quoteMeta ?? quoteAsset(ref.quoteId).meta;
      const inScale = side === "buy" ? quoteScaleOf(ref) : TOKEN_DECIMALS_SCALE;
      const outScale = side === "buy" ? TOKEN_DECIMALS_SCALE : quoteScaleOf(ref);
      return submit(`${dex}::router::swap_entry`, [
        Math.floor(whole * inScale),
        minOut === null ? 0 : Math.floor(minOut * outScale),
        side === "buy" ? quote : ref.token,
        side === "buy" ? ref.token : quote,
        false,
        account.address.toString(),
      ]);
    },
    [submit, account]
  );

  /**
   * Buy a handed-over coin through this contract, so the coin's own fee still
   * applies. The market is the venue's pool; this call takes Uptop's fee first
   * and hands the rest to the venue's router.
   */
  const buyViaVenue = useCallback(
    async (ref: CoinRef, whole: number, minTokOut: number | null) => {
      if (!account) throw new Error("Connect a wallet first");
      const inScale = quoteScaleOf(ref);
      return submit(lp("buy_via_venue"), [
        ref.token,
        Math.floor(whole * inScale),
        minTokOut === null ? 0 : Math.floor(minTokOut * TOKEN_DECIMALS_SCALE),
      ]);
    },
    [submit, account]
  );

  /**
   * A trade on the post-graduation venue, the market a graduated coin moves to.
   *
   * Same shape and same terms as the other venue path, but the move also keeps
   * the coin's own fee and its split: routed here, a trade pays the creator's
   * rate and the rest is swapped on the venue. The site does not change; only
   * which contract holds the liquidity does.
   */
  const buyViaStation = useCallback(
    async (ref: CoinRef, whole: number, minTokOut: number | null) => {
      if (!account) throw new Error("Connect a wallet first");
      return submit(lp("buy_via_station"), [
        ref.token,
        Math.floor(whole * quoteScaleOf(ref)),
        minTokOut === null ? 0 : Math.floor(minTokOut * TOKEN_DECIMALS_SCALE),
      ]);
    },
    [submit, account]
  );

  /** The same, selling: the venue swaps it and Uptop's fee comes off what it returns. */
  const sellViaStation = useCallback(
    async (ref: CoinRef, whole: number, minQuoteOut: number | null) => {
      if (!account) throw new Error("Connect a wallet first");
      return submit(lp("sell_via_station"), [
        ref.token,
        Math.floor(whole * TOKEN_DECIMALS_SCALE),
        minQuoteOut === null ? 0 : Math.floor(minQuoteOut * quoteScaleOf(ref)),
      ]);
    },
    [submit, account]
  );

  /** The same, selling: the swap runs at the venue and Uptop's fee comes off what it returns. */
  const sellViaVenue = useCallback(
    async (ref: CoinRef, whole: number, minQuoteOut: number | null) => {
      if (!account) throw new Error("Connect a wallet first");
      const outScale = quoteScaleOf(ref);
      return submit(lp("sell_via_venue"), [
        ref.token,
        Math.floor(whole * TOKEN_DECIMALS_SCALE),
        minQuoteOut === null ? 0 : Math.floor(minQuoteOut * outScale),
      ]);
    },
    [submit, account]
  );

  /** Spend a stranded buyback reserve on the venue, with the caller's floor. */
  const executeBuybackVenue = useCallback(
    (token: string, minTokensOut: number) =>
      submit(lp("execute_buyback_venue"), [token, minTokensOut]),
    [submit]
  );

  const claimCreatorFees = useCallback(
    (token: string) => submit(lp("claim_creator_fees"), [token]),
    [submit]
  );

  /**
   * Spend a coin's accrued buyback reserve on buying it from its own market
   * and burning those tokens. Before graduation that market is the curve;
   * after it, the contract's pool. Permissionless: the caller pays only gas,
   * so anyone can run it. The reserve was already taken as fees, so nothing
   * moves from the caller's balance.
   */
  const executeBuyback = useCallback(
    (token: string) => submit(lp("execute_buyback"), [token]),
    [submit]
  );

  // ----------------------------------------------------------
  // Staking — stake the meme token, earn the coin's quote asset
  // ----------------------------------------------------------

  const stake = useCallback(
    (token: string, wholeTokens: number) =>
      submit(lp("stake"), [
        token,
        Math.floor(wholeTokens * TOKEN_DECIMALS_SCALE),
      ]),
    [submit]
  );

  const unstake = useCallback(
    (token: string, wholeTokens: number) =>
      submit(lp("unstake"), [
        token,
        Math.floor(wholeTokens * TOKEN_DECIMALS_SCALE),
      ]),
    [submit]
  );

  const claimRewards = useCallback(
    (token: string) => submit(lp("claim_rewards"), [token]),
    [submit]
  );

  /** Post a message to the coin's on-chain chat. */
  const sendChatMessage = useCallback(
    (token: string, message: string) =>
      submit(fn("onchain_chat", "send_message"), [token, message]),
    [submit]
  );

  /**
   * Save the wallet's own profile on chain: name, avatar, bio, X handle and
   * website. Every limit is enforced by the module, so an over-long field is
   * rejected by the chain rather than by a copy of the rules here.
   */
  const setProfile = useCallback(
    (p: { name: string; avatar: string; bio: string; xHandle: string; website: string }) =>
      submit(fn("profile", "set_profile"), [
        p.name,
        p.avatar,
        p.bio,
        p.xHandle,
        p.website,
      ]),
    [submit]
  );

  /** Delete the wallet's profile. The site falls back to the address. */
  const clearProfile = useCallback(
    () => submit(fn("profile", "clear_profile"), []),
    [submit]
  );

  return {
    createCoin,
    buy,
    buyAndStake,
    sell,
    buyWithMin,
    sellWithMin,
    swapOnVenue,
    buyViaVenue,
    buyViaStation,
    sellViaVenue,
    sellViaStation,
    executeBuybackVenue,
    claimCreatorFees,
    executeBuyback,
    stake,
    unstake,
    claimRewards,
    sendChatMessage,
    setProfile,
    clearProfile,
    isLoading,
    error,
    isConnected: connected,
    accountAddress: account?.address?.toString(),
    contractAddress: CONTRACT_ADDRESS,
    octasPerApt: OCTAS_PER_APT,
  };
}

// ==========================================================
// Pool views — read-only helpers for a graduated coin's pool
// ==========================================================
//
// When a bonding curve sells out the coin does not stop. The contract turns
// the quote the curve raised plus the tokens held back from supply into a
// constant-product pool held INSIDE the contract, and trading continues in
// both directions against it. These wrap the five pool view functions so a
// caller reads typed values instead of raw vectors. Every one is a plain
// read: nothing here signs or submits a transaction.

/** Raw `u64` view value (decimal text) into a bigint, tolerating an empty value. */
function poolU64(value: unknown): bigint {
  const s = String(value ?? "").trim();
  if (!s || s === "null" || s === "undefined") return BigInt(0);
  const dot = s.indexOf(".");
  try {
    return BigInt(dot >= 0 ? s.slice(0, dot) || "0" : s);
  } catch {
    return BigInt(0);
  }
}

/** True once the coin's curve has sold out and the contract's pool is open. */
export async function poolLive(token: string): Promise<boolean> {
  const res = await view<unknown[]>(lp("pool_live"), [token], VIEW_TTL_MS);
  const v = res?.[0];
  return v === true || String(v) === "true";
}

/** A pool's two reserves, each in base units of its own asset. */
export interface PoolReserves {
  /** Quote base units held by the pool. */
  quote: bigint;
  /** Token base units held by the pool. */
  tokens: bigint;
}

/** The pool's quote and token reserves, in base units. Null when unreadable. */
export async function poolReservesOf(token: string): Promise<PoolReserves | null> {
  const res = await view<unknown[]>(lp("pool_reserves_of"), [token], VIEW_TTL_MS);
  if (!res || res.length < 2) return null;
  return { quote: poolU64(res[0]), tokens: poolU64(res[1]) };
}

/**
 * The pool's price, in quote base units per WHOLE token — the same unit the
 * existing curve price view returns. Null when unreadable.
 */
export async function poolPrice(token: string): Promise<number | null> {
  const res = await view<unknown[]>(lp("pool_price"), [token], VIEW_TTL_MS);
  if (!res || res.length < 1) return null;
  const n = Number(res[0]);
  return Number.isFinite(n) ? n : null;
}

/**
 * A pool estimate. `out` is in base units of the asset received, `fee` in
 * base units of the asset paid — the same shape `buy_estimate` /
 * `sell_estimate` return, which the contract already routes to the pool once
 * a coin is graduated.
 */
export interface PoolEstimate {
  out: bigint;
  fee: bigint;
}

/** Tokens a pool buy returns for `quoteIn` quote base units, plus the fee. */
export async function poolBuyEstimate(
  token: string,
  quoteIn: bigint | number | string
): Promise<PoolEstimate | null> {
  const res = await view<unknown[]>(
    lp("pool_buy_estimate"),
    [token, String(quoteIn)],
    VIEW_TTL_MS
  );
  if (!res || res.length < 2) return null;
  return { out: poolU64(res[0]), fee: poolU64(res[1]) };
}

/** Quote a pool sell returns for `tokenIn` token base units, plus the fee. */
export async function poolSellEstimate(
  token: string,
  tokenIn: bigint | number | string
): Promise<PoolEstimate | null> {
  const res = await view<unknown[]>(
    lp("pool_sell_estimate"),
    [token, String(tokenIn)],
    VIEW_TTL_MS
  );
  if (!res || res.length < 2) return null;
  return { out: poolU64(res[0]), fee: poolU64(res[1]) };
}
