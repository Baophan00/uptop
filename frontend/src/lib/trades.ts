/**
 * Which rows in a trade list are the same fill.
 *
 * A trade reaches the page from up to three places: the optimistic row placed
 * when the user submits, the venue's history once the coin has been handed
 * over, and the contract's own index. They are all "the same trade" carrying
 * slightly different numbers — the optimistic row holds the estimate the user
 * was quoted, the chain holds what actually filled, and the venue and the
 * contract stamp the same fill a second or two apart. Concatenating the three
 * showed one buy twice, one row short-priced and the next long, so the list
 * folds them together instead of listing them side by side.
 */

/** The fields a row must carry to be matched. Structural: `Trade` fits as-is. */
export type TradeRowLike = {
  id: string;
  type: string;
  trader?: string;
  amount: number | bigint;
  price: number | bigint;
  timestamp: number;
  pending?: boolean;
};

/** How far apart two rows about the same fill may be stamped, in seconds. */
export const SAME_FILL_WINDOW_SEC = 12;

/**
 * True when two rows describe one fill.
 *
 * Side and trader must match exactly — two wallets trading the same way at the
 * same second are two fills. An optimistic row's size is the estimate the user
 * was quoted, so it is not compared digit for digit; two on-chain rows of the
 * same fill must agree within a percent.
 */
export function sameTrade(a: TradeRowLike, b: TradeRowLike): boolean {
  if (a.type !== b.type) return false;
  if (
    String(a.trader ?? "").toLowerCase() !== String(b.trader ?? "").toLowerCase()
  ) {
    return false;
  }
  if (Math.abs(a.timestamp - b.timestamp) > SAME_FILL_WINDOW_SEC) return false;
  if (a.pending || b.pending) return true;
  const x = Math.abs(Number(a.amount) || 0);
  const y = Math.abs(Number(b.amount) || 0);
  const base = Math.max(x, y);
  return base === 0 || Math.abs(x - y) / base <= 0.01;
}

/**
 * Which of two rows for the same fill is the one to show: the settled row beats
 * the optimistic one, and a row that carries a price beats one that does not.
 */
function rank(t: TradeRowLike): number {
  return (t.pending ? 0 : 2) + (Number(t.price) > 0 ? 1 : 0);
}

/**
 * One row per fill, newest first.
 *
 * The real sources are folded in first so their numbers win over an estimate.
 */
export function mergeTradeRows<T extends TradeRowLike>(
  pending: T[],
  venue: T[],
  indexed: T[]
): T[] {
  const out: T[] = [];
  for (const t of [...venue, ...indexed, ...pending]) {
    const i = out.findIndex((o) => sameTrade(o, t));
    if (i < 0) out.push(t);
    else if (rank(t) > rank(out[i])) out[i] = t;
  }
  return out.sort((a, b) => b.timestamp - a.timestamp);
}
