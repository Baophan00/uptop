"use client";

import { INDEXER_ENDPOINT } from "./config";
import { apiKey, authHeaders, dropApiKey, keyIsTheProblem } from "./api-key";

/**
 * Rate-limit-aware Aptos Indexer client.
 *
 * The hosted indexer caps anonymous traffic per IP — 25,000 compute units per
 * 300 seconds — and answers anything over that with HTTP 429. Every component
 * that reads trades, holders or balances competes for the same budget, so an
 * unguarded client trips the cap and then every read comes back empty, which
 * reads on screen as "No trades yet" even though the data is on chain.
 *
 * This client keeps the app under the cap instead of tripping it:
 *
 *  - a short in-memory cache per `query + variables`, so a repeating poll that
 *    only changes one number does not re-spend the budget;
 *  - in-flight de-duplication, so two components asking the same question at
 *    the same moment share a single network call;
 *  - a global exponential cooldown after a 429 (30s → 60s → 120s → 300s,
 *    capped), reset on any success, during which no request is fired at all;
 *  - an optional API key (`NEXT_PUBLIC_APTOS_INDEXER_KEY`) that lifts the
 *    anonymous limit. Left unset by default, and never logged.
 *
 * The three outcomes are reported rather than collapsed into `null`, so the UI
 * can tell "the coin has no trades" from "we could not read the chain".
 */

export interface IndexerResult<T> {
  /** The value, or null when there is nothing to serve. */
  data: T | null;
  /** Served from cache past its TTL — real data, but possibly behind. */
  stale: boolean;
  /** No value and no cache: the read could not be made right now. */
  unavailable: boolean;
}

export interface IndexerOptions {
  /** Cache lifetime for a successful response, ms. Default 20s. */
  ttlMs?: number;
  /**
   * Ignore a fresh cache entry and go to the network. Still honours the
   * cooldown, so a force cannot hammer a rate-limited endpoint.
   */
  force?: boolean;
}

export interface IndexerStatus {
  /** True while a 429 cooldown is active. */
  limited: boolean;
  /** Whole seconds until the next read is allowed (0 when not limited). */
  retryInSeconds: number;
}

/** 429 backoff ladder, ms. The final step is the cap. */
const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];
const DEFAULT_TTL_MS = 20_000;

interface CacheEntry {
  data: unknown;
  /** Epoch ms at which the entry is no longer fresh (it stays usable as stale). */
  expires: number;
}

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<IndexerResult<unknown>>>();

/** Epoch ms before which no request may be fired. 0 = not cooling down. */
let cooldownUntil = 0;
/** Index into BACKOFF_MS for the *next* 429. -1 = no penalty pending. */
let backoffStep = -1;

function cacheKey(query: string, variables: Record<string, unknown>): string {
  // Variables are built from literals at every call site, so key order is
  // stable and JSON.stringify is a sufficient key.
  return `${query}\u0000${JSON.stringify(variables ?? {})}`;
}

/** The configured API key, or undefined once it has been retired. Never logged. */
function indexerApiKey(): string | undefined {
  return apiKey();
}

/** Open a cooldown at the next ladder step; returns the wait in ms. */
function enterCooldown(): number {
  backoffStep = Math.min(backoffStep + 1, BACKOFF_MS.length - 1);
  const wait = BACKOFF_MS[backoffStep];
  cooldownUntil = Date.now() + wait;
  return wait;
}

/** A successful read clears the penalty ladder entirely. */
function clearCooldown(): void {
  backoffStep = -1;
  cooldownUntil = 0;
}

/** Serve whatever the cache holds for a key, or report the read unavailable. */
function staleOrUnavailable<T>(key: string): IndexerResult<T> {
  const entry = cache.get(key);
  if (entry) return { data: entry.data as T, stale: true, unavailable: false };
  return { data: null, stale: false, unavailable: true };
}

/** The cooldown state, for a UI that wants to explain itself. */
export function indexerStatus(): IndexerStatus {
  const now = Date.now();
  if (cooldownUntil > now) {
    return {
      limited: true,
      retryInSeconds: Math.max(1, Math.ceil((cooldownUntil - now) / 1000)),
    };
  }
  return { limited: false, retryInSeconds: 0 };
}

async function runQuery<T>(
  query: string,
  variables: Record<string, unknown>,
  ttlMs: number,
  key: string
): Promise<IndexerResult<T>> {
  const auth = indexerApiKey();

  const send = (withKey: string | undefined) =>
    fetch(INDEXER_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders(withKey),
      },
      body: JSON.stringify({ query, variables }),
    });

  let res: Response;
  try {
    res = await send(auth);
  } catch (error) {
    // Offline or a transient network error — not rate limiting, so no cooldown.
    console.error("indexer request failed:", error);
    return staleOrUnavailable<T>(key);
  }

  // A refusal that names the key — a spent organization credit, a revoked key —
  // is not this caller's fault and not rate limiting either: retire the key and
  // ask again anonymously rather than starting a cooldown the wait cannot fix.
  if (!res.ok && auth) {
    const text = await res.text().catch(() => "");
    if (keyIsTheProblem(res.status, text)) {
      dropApiKey(`${res.status} ${text.slice(0, 120)}`);
      try {
        res = await send(undefined);
      } catch (error) {
        console.error("indexer retry failed:", error);
        return staleOrUnavailable<T>(key);
      }
    }
  }

  if (res.status === 429) {
    const wait = enterCooldown();
    console.warn(
      `Aptos indexer rate-limited (429); pausing indexer reads for ${Math.round(
        wait / 1000
      )}s.`
    );
    return staleOrUnavailable<T>(key);
  }

  if (!res.ok) {
    console.error(`indexer returned HTTP ${res.status}`);
    return staleOrUnavailable<T>(key);
  }

  let json: { data?: T; errors?: unknown };
  try {
    json = await res.json();
  } catch {
    return staleOrUnavailable<T>(key);
  }

  if (json.errors) {
    console.error("GraphQL error:", json.errors);
    return staleOrUnavailable<T>(key);
  }
  if (json.data === undefined) return staleOrUnavailable<T>(key);

  clearCooldown();
  cache.set(key, { data: json.data, expires: Date.now() + ttlMs });
  return { data: json.data, stale: false, unavailable: false };
}

/**
 * Run one indexer query under the cache / dedupe / cooldown rules.
 *
 * Never throws: every failure path resolves to a `IndexerResult`, so callers
 * can keep rendering instead of having to guard every read.
 */
export async function indexerQuery<T>(
  query: string,
  variables: Record<string, unknown> = {},
  opts: IndexerOptions = {}
): Promise<IndexerResult<T>> {
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  const key = cacheKey(query, variables);
  const now = Date.now();

  // 1. A fresh cache entry wins outright: no request at all.
  const entry = cache.get(key);
  if (entry && entry.expires > now && !opts.force) {
    return { data: entry.data as T, stale: false, unavailable: false };
  }

  // 2. Share one network call between concurrent callers of the same query.
  const existing = inflight.get(key);
  if (existing) return existing as Promise<IndexerResult<T>>;

  // 3. Cooling down: never fire. Serve the cache, or admit we cannot read.
  if (cooldownUntil > now) {
    return staleOrUnavailable<T>(key);
  }

  // 4. Go to the network once, and remember the promise until it settles.
  const pending = runQuery<T>(query, variables, ttlMs, key).finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, pending as Promise<IndexerResult<unknown>>);
  return pending;
}
