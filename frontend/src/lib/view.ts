"use client";

import { FULLNODE_ENDPOINT } from "./config";
import { apiKey, authHeaders, dropApiKey, keyIsTheProblem } from "./api-key";

/**
 * Cached view-function reads, over a plain POST to the node's own `/view`.
 *
 * Deliberately NOT the Aptos SDK's `aptos.view`. The SDK fetches the module ABI
 * (`GET /accounts/{address}/module/{name}`) before it will encode a call, and on
 * the live site that was the exact request the node answered with HTTP 429 —
 * `Per anonymous IP per origin rate limit exceeded. Limit: 25000 compute units
 * per 300 seconds window` — while a plain `POST /view` to the same node, from
 * the same browser, answered 200. The ABI is the biggest response the page asks
 * for and it is asked for again on every reload, so it is the first thing to
 * fall over. A view function takes its arguments as plain strings, so reads do
 * not need it at all.
 */
const cache = new Map<string, { data: unknown; expires: number }>();
/** Reads already on the wire, so two callers share one request. */
const inflight = new Map<string, Promise<unknown>>();

/**
 * Every view read is cached at least this long — one call per view per poll.
 *
 * The node caps each anonymous IP per origin at 25,000 compute units per 300s,
 * shared across every call the page makes. At a 5–6s lifetime a 30s poll
 * re-fired every view on every tick and burned the whole window, which is what
 * made the trade list, holders and chart blink out. A 30s lifetime keeps the
 * page inside the budget, and a fresh load still reads immediately because the
 * cache starts empty.
 */
export const VIEW_TTL_MS = 30_000;

/**
 * A view argument, as the node's `/view` endpoint takes it. Addresses, numbers
 * and strings go through as strings, but a `bool` parameter has to arrive as a
 * real boolean: the node rejects the string "false" for one.
 */
export type ViewArg = string | number | boolean | string[];

async function cachedView<T>(
  fn: string,
  typeArgs: string[],
  args: ViewArg[],
  ttl: number,
  force = false
): Promise<T> {
  // Type arguments are part of the key: `coin::balance<AptosCoin>` and the
  // same call with a different coin are different reads.
  const key = `${fn}<${typeArgs.join(",")}>::${args
    .map((a) => (Array.isArray(a) ? a.join("|") : String(a)))
    .join(",")}`;
  const hit = cache.get(key);
  if (!force && hit && hit.expires > Date.now()) return hit.data as T;

  // Two components can ask the same question in the same tick — the board's two
  // effects both fire on mount. Sharing the promise means the node is asked once
  // and both callers get that answer, instead of paying for the same read twice.
  const running = inflight.get(key);
  if (running) return running as Promise<T>;

  const work = (async (): Promise<T> => {
    const body = JSON.stringify({
      function: fn,
      type_arguments: typeArgs,
      arguments: args,
    });

    /** One attempt, with the key attached only while it is still trusted. */
    const post = (withKey: string | undefined) =>
      fetch(`${FULLNODE_ENDPOINT}/view`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...authHeaders(withKey),
        },
        body,
      });

    const sentKey = apiKey();
    let res = await post(sentKey);

    // A refusal is never answered from cache and never cached. If the refusal
    // names the key — a spent organization credit, a revoked key — retire it and
    // ask the same node once more without it: anonymous reads are still served.
    if (!res.ok && sentKey) {
      const text = await res.text().catch(() => "");
      if (!keyIsTheProblem(res.status, text)) {
        throw new Error(`view ${fn} failed: HTTP ${res.status}`);
      }
      dropApiKey(`${res.status} ${text.slice(0, 120)}`);
      res = await post(undefined);
    }

    if (!res.ok) throw new Error(`view ${fn} failed: HTTP ${res.status}`);

    const result = (await res.json()) as T;
    cache.set(key, { data: result, expires: Date.now() + ttl });
    return result;
  })();

  inflight.set(key, work as Promise<unknown>);
  try {
    return await work;
  } finally {
    inflight.delete(key);
  }
}

export async function view<T = unknown>(
  fn: string,
  args: ViewArg[] = [],
  ttl = VIEW_TTL_MS,
  force = false
): Promise<T> {
  return cachedView<T>(fn, [], args, ttl, force);
}

/**
 * Same as `view`, for generic functions that need explicit type arguments —
 * e.g. `0x1::coin::balance<0x1::aptos_coin::AptosCoin>` or
 * `0x1::primary_fungible_store::balance<0x1::fungible_asset::Metadata>`.
 */
export async function viewTyped<T = unknown>(
  fn: string,
  typeArgs: string[] = [],
  args: ViewArg[] = [],
  ttl = VIEW_TTL_MS,
  force = false
): Promise<T> {
  return cachedView<T>(fn, typeArgs, args, ttl, force);
}

/**
 * Batch view: call a view function for multiple addresses in parallel.
 */
export async function batchView<T = unknown>(
  fn: string,
  addresses: string[],
  ttl = VIEW_TTL_MS
): Promise<T[]> {
  return Promise.all(addresses.map((addr) => view<T>(fn, [addr], ttl)));
}
