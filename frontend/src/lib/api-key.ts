"use client";

/**
 * The Aptos API key, and the switch that retires it mid-session.
 *
 * The key belongs to a Geomi organization with a monthly credit. When that
 * credit is spent, the node refuses EVERY authenticated call with HTTP 429 —
 * including reads that would have been served for free to an anonymous caller.
 * The body says so in plain words: `Blocked due to MonthlyCredit cap`. That is
 * what took the coin board down: every view went out with the key attached, so
 * every view failed, and the page had nothing to show.
 *
 * So the key is a bonus, never a requirement. The first refusal that blames the
 * key turns it off for the rest of the page, and every read after that goes out
 * anonymously on the node's per-IP budget. One refusal retires it everywhere —
 * the node and the indexer bill the same organization, so a key refused at one
 * is refused at the other.
 */
const KEY_HEADER = "Authorization";

/** Set once the key has been refused; never back to false for this page. */
let keyOff = false;

/** Components that must stop asking for optional reads once the key is gone. */
const listeners = new Set<() => void>();

/**
 * Called when the key is retired, so a page can drop its OPTIONAL reads and
 * leave the anonymous budget for the ones that make it usable at all. The
 * anonymous budget is tiny: a board that spends it on per-row extras takes
 * itself down, which is worse than a missing 24h change.
 */
export function subscribeKeyRetired(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The configured key, or undefined once it has been retired. */
export function apiKey(): string | undefined {
  if (keyOff) return undefined;
  const key = process.env.NEXT_PUBLIC_APTOS_INDEXER_KEY;
  return key && key.trim() ? key.trim() : undefined;
}

/** True once reads are running anonymously. */
export function keyIsOff(): boolean {
  return keyOff;
}

/** The headers a read should carry, with the key only while it is still trusted. */
export function authHeaders(key?: string): Record<string, string> {
  return key ? { [KEY_HEADER]: `Bearer ${key}` } : {};
}

/**
 * Retire the key for the rest of the page. Logged once, with the node's own
 * words, so a developer sees why the budget changed without reading the bundle.
 */
export function dropApiKey(reason: string): void {
  if (keyOff) return;
  keyOff = true;
  console.warn(
    `Aptos API key retired for this session (${reason}). Reads continue on the anonymous budget.`
  );
  for (const listener of listeners) listener();
}

/**
 * Whether a refusal is about the key rather than about this caller's IP.
 *
 * Judged from the response the node actually sent. `MonthlyCredit cap` is the
 * one seen in practice; the rest cover a revoked, expired or misspelled key so
 * it is not retried forever. A 429 that names an IP or an application limit is
 * deliberately NOT matched: there the key is still doing its job, and dropping
 * it would make the next read worse.
 */
export function keyIsTheProblem(status: number, body: string): boolean {
  if (status === 401 || status === 403) return true;
  if (status !== 429) return false;
  return /monthlycredit cap|monthly credit|invalid api key|key (?:is )?(?:revoked|expired|disabled)/i.test(
    body
  );
}
