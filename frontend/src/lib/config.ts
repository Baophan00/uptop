/**
 * Single source of truth for on-chain configuration.
 *
 * Every address and every scaling factor here is network-dependent. Nothing
 * downstream may hard-code an asset address or assume 8 decimals — APT has 8,
 * USDC has 6, and the quote asset of a coin is chosen at creation.
 */

/**
 * Which chain this build talks to.
 *
 * Environment-driven so that shipping Mainnet is a build flag rather than an
 * edit: `NEXT_PUBLIC_NETWORK=mainnet npm run build`. The default stays testnet,
 * because a build that forgets the flag must not point at Mainnet.
 */
export const NETWORK: "testnet" | "mainnet" =
  process.env.NEXT_PUBLIC_NETWORK === "mainnet" ? "mainnet" : "testnet";

/**
 * The launchpad package address, per chain. Every module lives in one package.
 *
 * The Mainnet entry is filled in when the package is published there, and it is
 * the address the package is deployed UNDER — the multisig that holds the
 * upgrade and fee rights. It is never the testnet address: testnet coins and
 * balances do not exist on Mainnet, so a build that pointed there would read
 * nothing and trade nothing.
 */
/** Whether this build runs on Aptos mainnet. */
export const IS_MAINNET = NETWORK === "mainnet";

/** The chain, spelled out for copy: "Aptos testnet" / "Aptos mainnet". */
export const NETWORK_NAME = IS_MAINNET ? "Aptos mainnet" : "Aptos testnet";

/** The chain in one word, for badges and rows: "Testnet" / "Mainnet". */
export const NETWORK_LABEL = IS_MAINNET ? "Mainnet" : "Testnet";

/**
 * Where a visitor from another chain comes in. The sidebar link opens it in a
 * new tab, so nobody loses the coin they were looking at. Kept here next to the
 * network settings because it is the one address that changes per environment
 * only if the bridge itself changes.
 */
export const BRIDGE_URL = "https://app.panora.exchange/cross-chain";

/**
 * Where a testnet visitor gets the coin this build trades in. There is no way
 * around it: a wallet starts empty on a test network, and without this the first
 * thing the site asks for is a purchase nobody can make.
 */
export const FAUCET_URL = "https://aptos.dev/network/faucet";

export const CONTRACT_ADDRESSES: Record<"testnet" | "mainnet", string> = {
  // The lineage the live site has been on. A preview build points at another
  // package with NEXT_PUBLIC_CONTRACT_ADDRESS (a fresh testnet publish, for
  // example) without editing this file, so the two can sit side by side.
  // The fallback is the package uptop.fun actually reads today: if a build ever
  // ships without the environment variable, it must still land on the same
  // chain and the same coins, not on a retired package nobody is upgrading.
  testnet:
    process.env.NEXT_PUBLIC_CONTRACT_ADDRESS ||
    "0xdc2f9c69c2c5b17089471cef62c21abc8f51fcc28fe513fa6ecf18867e71376e",
  mainnet: "",
};

/** Contract package address for the chain this build targets. */
export const CONTRACT_ADDRESS = CONTRACT_ADDRESSES[NETWORK];

/**
 * Coins that exist only to prove the machinery works.
 *
 * They were created and pushed through by hand while building Uptop, so on a
 * page that reads nothing but the chain they look like any other launch. This
 * list is the only place the difference can live: the contract has no field for
 * "this one was a test", and adding one to a published package means an upgrade.
 * The Mainnet map is empty by construction — a fresh deploy starts with no coins.
 */
const TEST_COINS: Record<"testnet" | "mainnet", Record<string, string>> = {
  testnet: {
    // "Graduation Demo" ($GRAD): sold out, then handed to the test venue by hand.
    "0xb214a2c2033b42fbf1c66f36b716e55188ba068020dcac1a9741f04859f92323":
      "Test coin. Created and graduated by hand while building Uptop, to prove the graduation flow end to end. Not a real launch.",
    // "mydoge" ($D): sold out, never handed to a venue, still trading inside the contract's own pool.
    "0xbd17a6167324d3f8bd2c4f4d8dd6bcf3cb3f7feabe66dd6049d97ccb23f7b00b":
      "Test coin. Created while building Uptop; its curve sold out but it was never handed to a venue, so it still trades against the pool inside the contract. Not a real launch.",
    // "GRADDEMO" ($GDEMO): the coin the graduation test was run on, curve sold out end to end.
    "0x5413199023a1fe33cccc1062191e76674edbf03dbe95811bc0f856d114fb9b72":
      "Test coin. Its whole curve was bought out on purpose to check that a filled curve graduates and the progress bar reads 100%. Not a real launch.",
    // "VQCheck" ($VQC): created to verify the 5 119 opening curve after the upgrade.
    "0xdc6ba7456b77ffd4787b2443ddcdfe6b83892b336679fd2a7abff26a0af3641d":
      "Test coin. Created to check the opening market cap and the graduation target after a curve-constant upgrade. Not a real launch.",
  },
  mainnet: {},
};

/** An address in the one form a lookup can use: 0x, lowercase, no leading zeros. */
function normaliseAddress(value: string): string {
  const hex = String(value ?? "")
    .replace(/^0x/i, "")
    .replace(/^0+/, "")
    .toLowerCase();
  return `0x${hex || "0"}`;
}

/**
 * Why this coin is a test, or "" for every real one. Callers show nothing when
 * it is empty, so a Mainnet build carries no labels at all.
 */
export function testCoinNote(address: string): string {
  return TEST_COINS[NETWORK][normaliseAddress(address)] ?? "";
}

/**
 * Where the platform's own fee is paid, per chain.
 *
 * On Mainnet this is the multisig: the 0.5 APT launch fee lands there because
 * the treasury is the package account, and the 0.2% cut of an aggregator-routed
 * swap is sent there by the swap transaction itself. Empty until the multisig
 * exists, and an empty address means no integrator fee is attached to a quote.
 */
export const PLATFORM_FEE_WALLET: Record<"testnet" | "mainnet", string> = {
  testnet: "",
  mainnet: "",
};

/** The launchpad module. There is exactly one. */
export const LAUNCHPAD_MODULE = "launchpad";

export const INDEXER_ENDPOINT = `https://api.${NETWORK}.aptoslabs.com/v1/graphql`;
export const FULLNODE_URL = `https://fullnode.${NETWORK}.aptoslabs.com`;
/**
 * The node endpoint handed to the Aptos SDK, with the `/v1` path the SDK
 * expects.
 *
 * The SDK's own default for testnet is the shared `api.testnet.aptoslabs.com`
 * gateway, which rate-limits anonymous callers — HTTP 429, 25,000 compute units
 * per 300 seconds per IP — so every read made through the SDK failed in bursts:
 * the coin "disappeared", balances read zero and the percentage buttons went
 * dead. Pointing the SDK at the node directly removes that shared budget. The
 * node still has its own, far larger, limit.
 */
export const FULLNODE_ENDPOINT = `${FULLNODE_URL}/v1`;
export const EXPLORER_NETWORK = NETWORK;

// ============================================================
// Fee model - per coin, must mirror the Move contract exactly
// ============================================================

/**
 * The creator's trade-fee slider runs from 0% to 2% of a trade, in bps. Each
 * coin carries its OWN total fee, picked by its creator at creation and frozen
 * with the coin. There is no single global trade fee; never assume one.
 */
export const MAX_FEE_BPS = 200;

/**
 * Mirrors VIRTUAL_QUOTE_PER_DECADE in the Move module: whole quote units per
 * decade of decimals, for the APT pair. The decimals cancel against the display
 * scale, so this number IS the APT pair's whole-unit curve dial, on any decimals.
 */
export const VIRTUAL_QUOTE_PER_DECADE = 5_119;
/**
 * Mirrors VIRTUAL_QUOTE_PER_DECADE_FA, the same dial for a coin quoted in a
 * fungible asset (USDC, USDt). A stablecoin pair is meant to graduate at a round
 * 12 000, and 4 095 delivers that exactly: 4 095 × 800 000 000 000 000 /
 * 273 000 000 000 000 = 12 000, no remainder. Change it together with the Move
 * constant or the create preview starts promising a figure the chain will not take.
 */
export const VIRTUAL_QUOTE_PER_DECADE_FA = 4_095;
/** Mirrors VIRTUAL_TOKEN_INIT in the Move module. */
export const VIRTUAL_TOKEN_INIT_BASE = 1_073_000_000_000_000n;

/** Quote id 1 is APT; id 2 is a fungible asset, USDC or USDt. Mirrors the Move constants. */
export const QUOTE_APT_ID = 1;
export const QUOTE_FA_ID = 2;

/**
 * The dial a pair's curve opens on: 5 119 whole APT units for an APT pair, 4 095
 * whole stablecoin units for a dollar pair. Mirrors `virtual_quote_per_decade` in
 * the Move module. Never infer it from the quote's decimals alone: both pairs
 * cancel decimals the same way, so decimals carry no information about which pair
 * this is, and assuming they did is what made both pairs read one target.
 */
export function virtualQuotePerDecade(quote: number): number {
  return quote === QUOTE_APT_ID ? VIRTUAL_QUOTE_PER_DECADE : VIRTUAL_QUOTE_PER_DECADE_FA;
}

/**
 * The quote a curve must raise before it sells out, in the quote asset's base
 * units: the same geometry `sellout_quote` uses on chain, so the interface shows
 * a target the chain actually takes. The figure belongs to the PAIR, not to the
 * decimals: an APT coin raises 15 000.7326 APT, a stablecoin coin exactly
 * 12 000 USDC. Verified on chain — `migration_threshold()` returns 1500073260074
 * base units for the APT pair, and `sellout_quote_for_pair(2, usdc_meta)` returns
 * 12000000000 (6 decimals) for the dollar pair. Prefer that view when a read is
 * possible; this mirror is the offline copy for the create preview.
 */
export function graduationQuoteBase(quote: number, decimals: number): bigint {
  const curveBase = BigInt(CURVE_TOKENS_BASE);
  const virtualQuote = BigInt(virtualQuotePerDecade(quote)) * 10n ** BigInt(decimals);
  const vtAfter = VIRTUAL_TOKEN_INIT_BASE - curveBase;
  return (virtualQuote * curveBase + vtAfter - 1n) / vtAfter;
}

/** The same figure in whole quote units, for display. */
export function graduationQuoteUnits(quote: number, decimals: number): number {
  return Number(graduationQuoteBase(quote, decimals)) / Math.pow(10, decimals);
}

/** The platform's share of a coin's own fee: 30% of it. Mirrors PLATFORM_SHARE_BPS. */
export const PLATFORM_SHARE_BPS = 3_000;
/** The highest fee a creator may set, as a percentage number: 2. */
export const MAX_FEE_PCT = MAX_FEE_BPS / 100;

/** The create form's starting slider value: 1% (100 bps). */
export const DEFAULT_FEE_BPS = 100;

/**
 * The anti-snipe surcharge, buys only, indexed by the coin's on-chain age in
 * whole seconds. Each tier is the EXTRA bps on top of the coin's own fee, so a
 * coin charging 1% has a buy pay 6% at age 0, 4% at age 1, 2% at age 2, and the
 * plain 1% from age 3 on. Sells never carry it. This mirrors the contract's own
 * schedule so a preview prices a buy the same way the chain will.
 */
export const ANTI_SNIPE_TIERS: ReadonlyArray<{ maxAgeSecs: number; bps: number }> = [
  { maxAgeSecs: 0, bps: 500 },
  { maxAgeSecs: 1, bps: 300 },
  { maxAgeSecs: 2, bps: 100 },
];

/** Extra buy surcharge in bps at a given coin age: 500 at 0s, 300 at 1s, 100 at 2s, 0 from 3s on. */
export function antiSnipeBps(ageSecs: number): number {
  for (const tier of ANTI_SNIPE_TIERS) {
    if (ageSecs <= tier.maxAgeSecs) return tier.bps;
  }
  return 0;
}

/** The platform's share of a trade charged `totalBps`: a flat 30% of it. */
export function platformBpsFor(totalBps: number): number {
  // A flat 30% of the creator's fee, always inside it: a 1% coin pays the
  // platform 0.6% of the trade, a 2% coin. Mirrors `platform_bps_for`.
  return Math.floor((totalBps * PLATFORM_SHARE_BPS) / 10_000);
}

/** The coin destination's share of a trade charged `totalBps`: the remainder after the platform's 30% cut. */
export function destinationBpsFor(totalBps: number): number {
  return totalBps - platformBpsFor(totalBps);
}

/** Total fee in bps on a BUY: the coin's own fee plus the anti-snipe tier for its age. */
export function totalBuyBps(coinBps: number, ageSecs: number): number {
  return coinBps + antiSnipeBps(ageSecs);
}

/** bps as a percentage number: 100 -> 1, 30 -> 0.3. */
export const pctOfBps = (bps: number) => bps / 100;

/**
 * The display string for a bps amount: 100 -> "1%", 30 -> "0.3%", 230 -> "2.3%",
 * 0 -> "0%". Two decimals at most, trailing zeros dropped, so the number always
 * reads as the exact rate it is.
 */
export function formatBps(bps: number): string {
  return `${Number((bps / 100).toFixed(2))}%`;
}

/** The slider's own label for a bps value: 100 -> "1", 10 -> "0.1". */
export function bpsLabel(bps: number): string {
  return String(Number((bps / 100).toFixed(1)));
}

/**
 * The flat fee the contract charges inside `create_coin` on every successful
 * creation, paid to the treasury in APT. It is not curve liquidity, not a trade
 * fee and not a creator allocation, so a coin's raised quote does not move when
 * it is created.
 */
export const LAUNCH_FEE_OCTAS = 50_000_000;
export const LAUNCH_FEE_APT = 0.5;

/**
 * Where a coin's share of its own fee goes. The creator picks one when the coin
 * is made and it cannot change afterwards. Values must match `fee_mode` in Move.
 */
export type FeeMode = 0 | 1 | 2;

export interface FeeModeOption {
  id: FeeMode;
  label: string;
  sub: string;
  body: string;
}

export const FEE_MODES: FeeModeOption[] = [
  {
    id: 0,
    label: "Creator",
    sub: "You take it",
    body: "Every trade on this coin pays you this fee. It builds up per coin, and you claim it from the coin page whenever you like.",
  },
  {
    id: 1,
    label: "Holders",
    sub: "Stakers split it",
    body: "Every trade on this coin streams its holder share to the wallets staking it, over the hour after the trade, by how much each one has staked and how long it stayed staked. A holder must stake the coin to receive it. The stream only runs once the coin has at least 1,000,000 tokens staked in total; until then the share goes to the platform, so staking late cannot collect fees charged earlier.",
  },
  {
    id: 2,
    label: "Buyback & burn",
    sub: "Bought and burned",
    body: "Every trade on this coin pays into a reserve. Anyone can run the buyback, which buys the coin from its market and removes those tokens from supply for good. The price rises. Once the curve sells out the buyback trades against the pool instead.",
  },
];

export const feeMode = (id: number) =>
  FEE_MODES.find((m) => m.id === id) ?? FEE_MODES[0];

// ============================================================
// Quote assets
// ============================================================

/** APT's own fungible-asset metadata object. */
export const APT_FA = "0xa";

/**
 * USDC is issued by Circle, not by Aptos. The metadata object address is
 * derived from the account Circle deployed from, so every network differs.
 * Never reuse the testnet address on mainnet.
 */
export const USDC_METADATA: Record<string, string> = {
  testnet: "0x69091fbab5f7d635ee7ac5098cf0c1efbe31d68fec0f2cd565e8d168daf52832",
  mainnet: "0xbae207659db88bea0cbead6da0ed00aac12edcdda169e591cd41c94180b46f3b",
};

/**
 * The picker groups. A creator chooses a group first, then an asset inside it.
 * A group with nothing approved renders as one Coming soon row rather than a
 * list of tokens that cannot be chosen.
 */
export type QuoteGroupId = "native" | "staking" | "meme";

export interface QuoteGroup {
  id: QuoteGroupId;
  label: string;
  /** Nothing approved in this group yet. */
  comingSoon?: boolean;
  /** One line under the group's assets, when the group needs a caveat. */
  footer?: string;
}

export const QUOTE_GROUPS: QuoteGroup[] = [
  {
    id: "native",
    label: "Native",
    footer: "More assets are added over time.",
  },
  {
    id: "staking",
    label: "Liquid staking",
    footer: "More staking tokens are added over time.",
  },
  {
    id: "meme",
    label: "Meme coins",
    comingSoon: true,
    footer: "Meme coins can be used as a quote asset soon.",
  },
];

/**
 * USDt is issued by Tether, and on Aptos it exists on MAINNET ONLY: the token
 * carrying the ticker on testnet belongs to a faucet demo, not to Tether, so it
 * is deliberately absent here. Same rule as USDC, never carry an address across
 * networks.
 */
export const USDT_METADATA: Record<string, string> = {
  mainnet: "0x357b0b74bc833e95a115ad22604854d6b0fca151cecd94111770e5d6ffc9dc2b",
};

/**
 * Liquid staking tokens, each read off Aptos mainnet: a fungible asset with its
 * own metadata object and 8 decimals. None of the three exists on testnet.
 */
export const LST_METADATA: Record<string, string> = {
  amAPT: "0xa259be733b6a759909f92815927fa213904df6540519568692caf0b068fe8e62",
  thAPT: "0xa0d9d647c5737a5aed08d2cfeb39c31cf901d44bc4aa024eaa7e5e68b804e011",
  kAPT: "0x821c94e69bc7ca058c913b7b5e6b0a5c9fd1523d58723a966fb8c1f5ea888105",
};

export interface QuoteAsset {
  /** Stable key for UI state. Never the contract's own quote id. */
  key: string;
  /** Which group of the picker lists this asset. */
  group: QuoteGroupId;
  /** 1 = APT, 2 = arbitrary FA. Matches the Move constants. */
  id: number;
  label: string;
  symbol: string;
  /** Short description for the asset card. */
  sub: string;
  /** Fungible-asset metadata object. */
  meta: string;
  decimals: number;
  /**
   * True only when the chain can take this asset today. An asset listed with
   * `enabled: false` is shown so a creator can see what is coming, and it
   * cannot be chosen.
   */
  enabled: boolean;
  /** The asset exists on mainnet only, so a testnet build must not offer it. */
  mainnetOnly?: boolean;
  /** Shown in place of the description when the asset cannot be chosen. */
  note?: string;
  /** Logo under /public/assets. */
  logo: string;
}

/**
 * The approved quote assets, and the ONLY list the picker may render. An asset
 * reaches this list by being read off the chain (metadata object, decimals) and
 * by having its graduation path verified. Nothing is imported wholesale from a
 * DEX or an aggregator.
 *
 * Order matters for `quoteAsset(id)`, the fallback for a coin whose metadata is
 * not listed here: the first entry of a kind is the one shown, so USDC, the
 * asset that has actually run, comes before USDt.
 */
export const QUOTE_ASSETS: QuoteAsset[] = [
  {
    key: "apt",
    group: "native",
    id: 1,
    label: "APT",
    symbol: "APT",
    sub: "Aptos",
    meta: APT_FA,
    decimals: 8,
    enabled: true,
    logo: "/assets/apt.svg",
  },
  {
    key: "usdc",
    group: "native",
    id: 2,
    label: "USDC",
    symbol: "USDC",
    sub: "USD Coin",
    meta: USDC_METADATA[NETWORK] ?? USDC_METADATA.testnet,
    decimals: 6,
    enabled: true,
    logo: "/assets/usdc.png",
  },
  {
    key: "usdt",
    group: "native",
    id: 2,
    label: "USDt",
    symbol: "USDt",
    sub: "Tether USD",
    meta: USDT_METADATA[NETWORK] ?? "",
    decimals: 6,
    // Mainnet only: there is no Tether-issued USDt on testnet to quote against.
    enabled: IS_MAINNET,
    mainnetOnly: true,
    note: "Mainnet only",
    logo: "/assets/usdt.png",
  },
  {
    key: "amapt",
    group: "staking",
    id: 2,
    label: "amAPT",
    symbol: "amAPT",
    sub: "Amnis",
    meta: LST_METADATA.amAPT,
    decimals: 8,
    // Mainnet only, and live the moment its row is approved in the on-chain
    // registry: the picker asks the chain whether the asset is listed and
    // enabled, so this flag alone cannot offer one the registry has not listed.
    enabled: IS_MAINNET,
    mainnetOnly: true,
    note: IS_MAINNET ? undefined : "Mainnet only",
    logo: "/assets/amapt.png",
  },
  {
    key: "thapt",
    group: "staking",
    id: 2,
    label: "thAPT",
    symbol: "thAPT",
    sub: "Thala",
    meta: LST_METADATA.thAPT,
    decimals: 8,
    // Same rule as amAPT: mainnet only, offered by the chain's own registry.
    enabled: IS_MAINNET,
    mainnetOnly: true,
    note: IS_MAINNET ? undefined : "Mainnet only",
    logo: "/assets/thapt.png",
  },
  {
    key: "kapt",
    group: "staking",
    id: 2,
    label: "kAPT",
    symbol: "kAPT",
    sub: "Kofi",
    meta: LST_METADATA.kAPT,
    decimals: 8,
    // Same rule as amAPT: mainnet only, offered by the chain's own registry.
    enabled: IS_MAINNET,
    mainnetOnly: true,
    note: IS_MAINNET ? undefined : "Mainnet only",
    logo: "/assets/kapt.svg",
  },
];

/** The asset a fresh form starts on. */
export const DEFAULT_QUOTE_KEY = "apt";

/**
 * Where a coin's market can be sent when its curve sells out, as the picker
 * offers it. The ids match the contract's own (`VENUE_SELF`, `VENUE_THALA`,
 * `VENUE_HYPERION`), and the contract decides which of them a pair may use:
 * this list only says what to call them. Hyperion's permissionless pools take
 * APT as the quote side only, so a pair quoted in anything else can never be
 * offered it.
 */
export interface GraduationVenue {
  id: number;
  label: string;
  sub: string;
  /** Shown above the name, so the choice reads at a glance. */
  logo: string;
  /**
   * Off for every pair right now, not because of the pair. A venue that is off
   * is still listed, so the road ahead is visible, and says why instead of
   * blaming the quote asset.
   */
  off?: boolean;
}

export const GRADUATION_VENUES: ReadonlyArray<GraduationVenue> = [
  {
    id: 0,
    label: "Uptop pool",
    sub: "Stays on Uptop, no outside DEX",
    logo: "/uptop-logo.png",
  },
  {
    id: 1,
    label: "ThalaSwap",
    /* ThalaSwap V2 is live on mainnet and nowhere else, so on a testnet build the
       move this card promises cannot run: it says what it is instead of offering
       a road that ends in a failed sell-out. */
    sub: IS_MAINNET ? "Pool moves to the DEX" : "Mainnet only",
    logo: "/assets/venue-thala.png",
    off: !IS_MAINNET,
  },
  {
    id: 2,
    label: "Hyperion",
    sub: "Not available yet",
    logo: "/assets/venue-hyperion.jpg",
    off: true,
  },
];

/**
 * The venue a fresh form starts on. On mainnet that is the DEX pool a graduated
 * coin gets today; on testnet it is this contract's own pool, because the DEX
 * half of that road is not deployed there and starting on it would set a launch
 * up to fail at sell-out.
 */
export const DEFAULT_VENUE_ID = IS_MAINNET ? 1 : 0;

/** Whether an asset's approved row allows a venue, from its `venues` bitmask. */
export function venueAllowedMask(mask: number, venueId: number): boolean {
  return ((mask >> venueId) & 1) === 1;
}

/** Every venue a mask allows. */
export function venuesInMask(mask: number): number[] {
  return GRADUATION_VENUES.filter((v) => venueAllowedMask(mask, v.id)).map((v) => v.id);
}

/** The asset with this key, falling back to the default asset. */
export function quoteAssetByKey(key: string): QuoteAsset {
  return (
    QUOTE_ASSETS.find((q) => q.key === key) ??
    QUOTE_ASSETS.find((q) => q.key === DEFAULT_QUOTE_KEY)!
  );
}

/** The approved assets of one group, in list order. */
export function quoteAssetsInGroup(group: QuoteGroupId): QuoteAsset[] {
  return QUOTE_ASSETS.filter((q) => q.group === group);
}

/**
 * True when the chain this build talks to actually has the asset, so a read
 * against it can be made. A mainnet-only asset on a testnet build would answer
 * HTTP 400 and take the whole page down with it, so reads are filtered here
 * rather than guarded at each call site.
 */
export function quoteAssetOnNetwork(q: QuoteAsset): boolean {
  return Boolean(q.meta) && (!q.mainnetOnly || IS_MAINNET);
}

export const DEFAULT_QUOTE_ID = 1;

export function quoteAsset(id: number): QuoteAsset {
  return (
    QUOTE_ASSETS.find((q) => q.id === id) ??
    QUOTE_ASSETS.find((q) => q.id === DEFAULT_QUOTE_ID)!
  );
}

export function quoteAssetByMeta(meta: string): QuoteAsset | undefined {
  const m = meta.toLowerCase();
  return QUOTE_ASSETS.find((q) => q.meta.toLowerCase() === m);
}

/** Label to show for a coin whose quote metadata may be a custom FA. */
export function quoteLabel(id: number, meta?: string): string {
  if (meta) {
    const known = quoteAssetByMeta(meta);
    if (known) return known.symbol;
    return `${meta.slice(0, 6)}…${meta.slice(-4)}`;
  }
  return quoteAsset(id).symbol;
}

/** Base units per whole unit of a quote asset. */
export function quoteScale(id: number, meta?: string): number {
  const known = meta ? quoteAssetByMeta(meta) : undefined;
  const decimals = known?.decimals ?? quoteAsset(id).decimals;
  return Math.pow(10, decimals);
}

// ============================================================
// Curve / token scaling
// ============================================================

export const TOKEN_DECIMALS_SCALE = 1_000_000;
export const TOKEN_DECIMALS = 6;

/**
 * There is no single graduation constant. A coin's real sell-out amount depends
 * on its quote asset's decimals, so it is read per coin from the chain:
 * `sellout_quote_for(token)` returns it in that coin's own quote base units.
 *
 * The share of supply below is the only fixed curve number.
 */
/**
 * The share of supply the curve sells, and the share held back for the pool.
 * Mirrors CURVE_TOKENS / POOL_TOKENS in the Move module, change both together.
 */
export const CURVE_TOKENS_BASE = 800_000_000_000_000;
export const POOL_TOKENS_BASE = 200_000_000_000_000;
/** Same two numbers in whole tokens, for display. */
export const CURVE_TOKENS = 800_000_000;
export const POOL_TOKENS = 200_000_000;

export const OCTAS_PER_APT = 100_000_000;

// ============================================================
// Helpers
// ============================================================

/** Fully-qualified Move function in the launchpad module. */
export function fn(
  module: string,
  name: string
): `${string}::${string}::${string}` {
  return `${CONTRACT_ADDRESS}::${module}::${name}` as `${string}::${string}::${string}`;
}

/** Fully-qualified Move function in the canonical launchpad module. */
export function lp(name: string): `${string}::${string}::${string}` {
  return fn(LAUNCHPAD_MODULE, name);
}

export function explorerUrl(kind: "txn" | "account", value: string): string {
  return `https://explorer.aptoslabs.com/${kind}/${value}?network=${EXPLORER_NETWORK}`;
}

/**
 * Coins that must never surface in the UI because their curve constants were
 * set while `VIRTUAL_QUOTE_PER_DECADE` was temporarily lowered for a demo, or
 * for any other reason are not meant for users. Stored as a set of token
 * addresses. Checked by `fetchAllCoins` so they never reach a board.
 */
export const HIDDEN_COINS: ReadonlySet<string> = new Set([
  "0x175bc0caff9d87ca3c0c508a782fb97200303b05186aaa3f2f002fa5ddf2b9a5",
]);

/**
 * A number below one, written out in full. Never in exponent notation.
 *
 * `1.00e-8` is how JavaScript prints a small number and how no exchange does:
 * a reader scanning a column of prices needs the same shape on every row. This
 * picks enough decimals to show six significant digits and then drops the
 * trailing zeros, so `1.242e-5` reads `0.00001242` and `1e-8` reads
 * `0.00000001`. Prices live between a token's smallest unit and its supply, so
 * the precision ceiling below covers everything the curve can produce.
 */
export function decimalBelowOne(value: number, minDp = 8): string {
  const magnitude = Math.ceil(-Math.log10(Math.abs(value)));
  const dp = Math.min(20, Math.max(minDp, magnitude + 5));
  const text = value.toFixed(dp).replace(/0+$/, "").replace(/\.$/, "");
  // Nothing survived the trim: the value is smaller than the printed precision.
  // Say so rather than print a zero that would read as "worthless".
  return text === "0" ? "<0.00000000000000000001" : text;
}

/** Compact display for a quote amount already scaled to whole units. */
export function formatAmount(value: number, maxDp = 4): string {
  if (!Number.isFinite(value)) return "0";
  if (value === 0) return "0";
  if (Math.abs(value) < 1) return decimalBelowOne(value, maxDp > 0 ? 6 : 0);
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (Math.abs(value) >= 1_000) return `${(value / 1_000).toFixed(2)}K`;
  return value.toFixed(maxDp).replace(/\.?0+$/, "");
}

/**
 * How many decimals a price column prints, decided ONCE PER COIN from the
 * coin's own price rather than per row.
 *
 * Four significant digits: a price of 0.0000002649 needs ten decimals to show
 * `2649`, one of 0.5 needs four. Deciding from each row instead made two rows
 * of the same coin different widths — one short, one long — so the column
 * changed shape as the price ticked. Every row of a coin shares this number,
 * so the column is the same width on every row and only the digits move.
 */
export function priceDecimals(reference: number): number {
  if (!Number.isFinite(reference) || reference <= 0) return 8;
  // `3 - log10` is four significant digits: 2.64924e-7 → 10 decimals
  // (`0.0000002649`), 0.5 → 4 (`0.5000`), 25 → 2 (`25.00`), 1234 → 0.
  return Math.min(12, Math.max(0, 3 - Math.floor(Math.log10(reference))));
}

/**
 * A price rounded to a fixed precision, padded with zeros so that two rows of
 * the same coin are always the same length: `0.0000002649` and `0.0000000931`.
 *
 * A price that could not be read is not a price of zero — the row says `—`
 * rather than claiming the token is worthless — and a price too small for the
 * column prints a floor instead of rounding away to a zero.
 */
export function formatPriceAt(price: number, decimals: number): string {
  if (!Number.isFinite(price) || price <= 0) return "—";
  const dp = Math.max(0, decimals);
  const text = price.toFixed(dp);
  if (!/^0(\.0*)?$/.test(text)) return text;
  return dp > 0 ? `<0.${"0".repeat(dp - 1)}1` : "<1";
}
