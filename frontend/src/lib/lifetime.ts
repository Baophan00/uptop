import { CONTRACT_ADDRESS, FULLNODE_ENDPOINT, INDEXER_ENDPOINT } from "@/lib/config";

/**
 * Totals per fee destination, including the part that has already left.
 *
 * The contract counts only what is sitting in it right now: creator fees not yet
 * claimed, buyback reserves not yet spent, protocol fees not yet withdrawn. Once
 * a claim happens that number drops, so on its own a coin looks as if it paid
 * less than it did. These totals add the part that moved back on, taken from the
 * events of the transactions that moved it: the indexer lists the transactions
 * that called each entry function, and the fullnode returns their events. Both
 * are reads of chain history, so nothing here is estimated.
 *
 * Amounts land in the quote asset's base units, and APT and USDC amounts cannot
 * be added to each other, so only APT-quoted coins are counted. Every figure
 * this module returns is APT.
 */

const LAUNCHPAD = CONTRACT_ADDRESS;
/** APT is keyed by 0xa in the contract's per-asset accounting. */
const APT = "0xa";

type ChainEvent = { type?: string; data?: Record<string, unknown> };

/** Transaction versions that called one entry function, newest first. */
async function callVersions(fn: string, limit: number): Promise<number[]> {
  const query =
    `query { user_transactions(where: {entry_function_id_str: {_eq: "${LAUNCHPAD}::launchpad::${fn}"}}, ` +
    `limit: ${limit}, order_by: {version: desc}) { version } }`;
  const res = await fetch(INDEXER_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  });
  if (!res.ok) return [];
  const body = await res.json();
  const rows = (body?.data?.user_transactions ?? []) as { version: number }[];
  return rows.map((r) => r.version).filter((v) => Number.isFinite(v));
}

/** The events one transaction emitted. */
async function txEvents(version: number): Promise<ChainEvent[]> {
  try {
    const res = await fetch(`${FULLNODE_ENDPOINT}/transactions/by_version/${version}`);
    if (!res.ok) return [];
    const tx = await res.json();
    return (tx?.events ?? []) as ChainEvent[];
  } catch {
    return [];
  }
}

/**
 * Sum one numeric field of one event type across every call of an entry
 * function. `keep` filters the events whose amount belongs to an APT-quoted
 * coin; `keepQuote` does the same for events that carry a quote asset instead.
 */
async function sumEvents(
  fn: string,
  eventNames: string[],
  field: string,
  keep?: (token: string) => boolean,
  limit = 200,
): Promise<{ total: number; count: number }> {
  const versions = await callVersions(fn, limit);
  if (versions.length === 0) return { total: 0, count: 0 };
  const all = await Promise.all(versions.map(txEvents));
  let total = 0;
  let count = 0;
  for (const list of all) {
    for (const ev of list) {
      const type = String(ev?.type ?? "");
      if (!eventNames.some((n) => type.endsWith(`::launchpad::${n}`))) continue;
      const data = ev?.data ?? {};
      if (keep && !keep(String(data.token ?? ""))) continue;
      const value = Number(data[field]);
      if (Number.isFinite(value) && value > 0) {
        total += value;
        count += 1;
      }
    }
  }
  return { total, count };
}

/**
 * Creator fees already claimed, split by the asset they were paid in, for a
 * given set of coins: one scan, two buckets, because APT and USDC amounts
 * cannot be added together and pretending otherwise would print a number that
 * means nothing.
 *
 * Returns null when the scan fails, so a caller shows nothing instead of a
 * figure it cannot stand behind. The scan is bounded by the indexer query (see
 * `callVersions`), so this is what the node still hands back.
 */
export async function fetchClaimedForCoins(
  coins: { address: string; isApt: boolean }[],
): Promise<{ apt: number; usdc: number; count: number } | null> {
  const bucket = new Map(coins.map((c) => [c.address.toLowerCase(), c.isApt]));
  if (bucket.size === 0) return { apt: 0, usdc: 0, count: 0 };
  try {
    const versions = await callVersions("claim_creator_fees", 200);
    if (versions.length === 0) return { apt: 0, usdc: 0, count: 0 };
    const lists = await Promise.all(versions.map(txEvents));
    let apt = 0;
    let usdc = 0;
    let count = 0;
    for (const list of lists) {
      for (const ev of list) {
        if (!String(ev?.type ?? "").endsWith("::launchpad::CreatorFeesClaimed")) continue;
        const data = ev?.data ?? {};
        const isApt = bucket.get(String(data.token ?? "").toLowerCase());
        if (isApt === undefined) continue;
        const value = Number(data.amount);
        if (!Number.isFinite(value) || value <= 0) continue;
        if (isApt) apt += value;
        else usdc += value;
        count += 1;
      }
    }
    return { apt, usdc, count };
  } catch {
    return null;
  }
}

export interface LifetimeTotals {
  /** Creator fees already claimed, in APT base units. */
  creatorClaimed: number;
  creatorClaimCount: number;
  /** Quote already spent on buybacks, in APT base units. */
  buybackSpent: number;
  buybackRunCount: number;
  /** Protocol fees already withdrawn from the contract, in APT base units. */
  treasuryWithdrawn: number;
  /** Rewards already claimed by stakers, in APT base units. */
  rewardsClaimed: number;
}

/**
 * Read the lifetime totals. Returns null when a read fails, so the caller keeps
 * showing the held figures alone rather than a total it cannot stand behind.
 */
export async function fetchLifetimeTotals(
  aptCoins: string[],
): Promise<LifetimeTotals | null> {
  const aptSet = new Set(aptCoins.map((a) => a.toLowerCase()));
  const keepCoin = (token: string) => aptSet.has(token.toLowerCase());
  try {
    const [creator, buyback, venue, treasury, rewards] = await Promise.all([
      sumEvents("claim_creator_fees", ["CreatorFeesClaimed"], "amount", keepCoin),
      sumEvents("execute_buyback", ["BuybackExecuted"], "quote_spent", keepCoin),
      sumEvents("execute_buyback_venue", ["BuybackExecutedOnVenue"], "quote_spent", keepCoin),
      sumEvents("withdraw_protocol_fees", ["ProtocolFeesWithdrawn"], "amount", (token) => token.toLowerCase() === APT),
      sumEvents("claim_rewards", ["RewardClaimed"], "amount", keepCoin),
    ]);
    return {
      creatorClaimed: creator.total,
      creatorClaimCount: creator.count,
      buybackSpent: buyback.total + venue.total,
      buybackRunCount: buyback.count + venue.count,
      treasuryWithdrawn: treasury.total,
      rewardsClaimed: rewards.total,
    };
  } catch {
    return null;
  }
}
