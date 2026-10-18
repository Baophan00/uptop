/**
 * Tests for the wallet-layer repair in `lib/wallet-layer.ts`.
 *
 * This is the path that runs when the wallet chunk does not arrive: the sidebar
 * is left with a button that cannot connect, a repairable failure the browser
 * KEEPS (so repeating the request is not a retry), and a hard cap so a tab
 * cannot reload in a loop. Reported from an iPhone as "it keeps loading, it
 * won't connect".
 *
 * Run: npm test
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  CHUNK_FAILURE,
  failedChunkUrl,
  reloadAttempts,
  reloadFresh,
  repairChunkFromError,
  requestConnect,
  takeConnectRequest,
} from "../src/lib/wallet-layer.ts";

/** Install the browser globals the module reads, and record what it does. */
function installBrowser(href = "https://uptop.fun/token?address=0xabc") {
  const store = new Map<string, string>();
  const replaced: string[] = [];
  const fetched: string[] = [];

  (globalThis as any).sessionStorage = {
    getItem: (k: string) => (store.has(k) ? (store.get(k) as string) : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
  };
  (globalThis as any).location = {
    origin: "https://uptop.fun",
    href,
    replace: (u: string) => void replaced.push(u),
  };
  // Run the deferred replace immediately so the test can read the result.
  (globalThis as any).window = {
    setTimeout: (fn: () => void) => {
      fn();
      return 0;
    },
  };
  (globalThis as any).fetch = async (u: string) => {
    fetched.push(u);
    return { ok: true };
  };

  return { store, replaced, fetched };
}

test("the chunk URL is read from both shapes of failure", () => {
  const dynamicImport = new TypeError(
    "Failed to fetch dynamically imported module: https://uptop.fun/_next/static/chunks/0abc.js"
  );
  assert.equal(
    failedChunkUrl(dynamicImport, "https://uptop.fun"),
    "https://uptop.fun/_next/static/chunks/0abc.js"
  );

  // A missing script reports itself on the element, with no message.
  assert.equal(
    failedChunkUrl({ target: { src: "/_next/static/chunks/rel.js" } }, "https://uptop.fun"),
    "https://uptop.fun/_next/static/chunks/rel.js"
  );

  assert.equal(failedChunkUrl(new Error("Loading chunk 5 failed."), "https://uptop.fun"), null);
  assert.equal(failedChunkUrl(undefined, "https://uptop.fun"), null);
});

test("the failure patterns cover what browsers actually print", () => {
  for (const message of [
    "Loading chunk 123 failed. (missing: https://uptop.fun/_next/static/chunks/a.js)",
    "ChunkLoadError: Loading chunk 4 failed.",
    "Failed to fetch dynamically imported module: https://uptop.fun/_next/static/chunks/a.js",
    "Importing a module script failed.",
    "error loading dynamically imported module",
  ]) {
    assert.ok(CHUNK_FAILURE.test(message), `not matched: ${message}`);
  }
  assert.equal(CHUNK_FAILURE.test("Request failed with status code 500"), false);
});

test("the repair overwrites the failed file before anything reloads", async () => {
  const { fetched } = installBrowser();
  const url = repairChunkFromError(
    new TypeError(
      "Failed to fetch dynamically imported module: https://uptop.fun/_next/static/chunks/0abc.js"
    )
  );
  assert.equal(url, "https://uptop.fun/_next/static/chunks/0abc.js");
  // The fetch is what replaces the browser's stored failure.
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(fetched, ["https://uptop.fun/_next/static/chunks/0abc.js"]);
});

test("reloading uses a URL the cache has never seen and keeps the query", () => {
  const { replaced } = installBrowser("https://uptop.fun/token?address=0xabc");
  assert.equal(reloadFresh(), true);
  assert.equal(replaced.length, 1);
  const target = new URL(replaced[0]);
  assert.equal(target.origin, "https://uptop.fun");
  assert.equal(target.pathname, "/token");
  // The page the visitor was on survives, only the cache-buster is added.
  assert.equal(target.searchParams.get("address"), "0xabc");
  assert.ok(Number(target.searchParams.get("r")) > 0);
});

test("a tab may repair itself three times and then must stop", () => {
  const { replaced } = installBrowser();
  assert.equal(reloadFresh(), true);
  assert.equal(reloadAttempts(), 1);
  assert.equal(reloadFresh(), true);
  assert.equal(reloadFresh(), true);
  assert.equal(reloadAttempts(), 3);
  // A fourth would be a loop, so the caller is told to say something instead.
  assert.equal(reloadFresh(), false);
  assert.equal(replaced.length, 3);
});

test("a Connect press survives until the real button takes it, once", () => {
  installBrowser();
  assert.equal(takeConnectRequest(), false);
  requestConnect();
  assert.equal(takeConnectRequest(), true);
  assert.equal(takeConnectRequest(), false);
});
