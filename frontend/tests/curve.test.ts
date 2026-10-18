/**
 * Tests for the bonding-curve maths the UI mirrors from the Move module.
 *
 * Every price, market cap and chart point on the site is computed here rather
 * than read from the chain, so a silent drift between these formulas and the
 * contract would show wrong numbers with full confidence. The contract's
 * invariant is 128-bit, so these are BigInt comparisons, not floats.
 *
 * Run: npm test
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  TOKEN_SCALE,
  TOTAL_SUPPLY,
  quoteInForTokens,
  quoteOutForTokens,
  priceOf,
  pricePerToken,
  marketCapOf,
  replayCurve,
  TIMEFRAMES,
  TIMEFRAME_SECS,
} from "../src/lib/curve.ts";

test("quoteInForTokens rounds UP, the way the contract charges", () => {
  // k = 21, and 21 / (3 - 1) = 10.5. Floor would return 3; the contract's ceil
  // division returns 11 - 7 = 4. This is the whole reason the replay can match
  // an on-chain price instead of drifting a unit low per trade.
  assert.equal(quoteInForTokens(7n, 3n, 1n), 4n);
  // 10_000_000 / 900 = 11111.11… → 11112 - 10000 = 1112
  assert.equal(quoteInForTokens(10_000n, 1_000n, 100n), 1_112n);
});

test("quoteInForTokens refuses the degenerate cases", () => {
  assert.equal(quoteInForTokens(10_000n, 1_000n, 0n), 0n); // nothing bought
  assert.equal(quoteInForTokens(0n, 1_000n, 10n), 0n); // empty quote side
  assert.equal(quoteInForTokens(10_000n, 1_000n, 1_000n), 0n); // whole curve
  assert.equal(quoteInForTokens(10_000n, 1_000n, 5_000n), 0n); // more than left
});

test("quoteOutForTokens rounds the same way, in the curve's favour", () => {
  // 21 / (3 + 1) = 5.25 → 6, so 7 - 6 = 1
  assert.equal(quoteOutForTokens(7n, 3n, 1n), 1n);
  // 10_000_000 / 1100 = 9090.9… → 9091, so 10000 - 9091 = 909
  assert.equal(quoteOutForTokens(10_000n, 1_000n, 100n), 909n);
});

test("a buy then an equal sell cannot return more than was paid", () => {
  const vq0 = 10_000n;
  const vt0 = 1_000n;
  const amount = 100n;

  const paid = quoteInForTokens(vq0, vt0, amount);
  const vq1 = vq0 + paid;
  const vt1 = vt0 - amount;
  const back = quoteOutForTokens(vq1, vt1, amount);
  const [end] = replayCurve(
    vq0,
    vt0,
    [
      { amount: Number(amount), isBuy: true },
      { amount: Number(amount), isBuy: false },
    ]
  ).slice(-1);

  assert.ok(back <= paid, `round trip returned ${back}, paid ${paid}`);
  // The curve never loses its edge: it ends at or above where it started.
  assert.ok(end.vq >= vq0, `ended at ${end.vq}, started at ${vq0}`);
  assert.equal(end.vt, vt0);
});

test("price and market cap scale with the coin's own quote decimals", () => {
  // 1 APT per token, expressed in octas, is 10^8.
  assert.equal(pricePerToken(100_000_000n, 8), 1);
  assert.equal(pricePerToken(100_000_000n, 6), 100); // 6-decimal quote: USDC-like
  // 10_000 / 1_000 tokens scaled by 10^6 = 10 whole tokens of 10^-2 … i.e. 0.1
  assert.equal(pricePerToken(10_000_000n, 8), 0.1);
  assert.equal(marketCapOf(10_000_000n, 8), 0.1 * TOTAL_SUPPLY);
  assert.equal(marketCapOf(100_000_000n, 8), TOTAL_SUPPLY); // 1 quote/token
});

test("priceOf agrees with the token scale the module mints", () => {
  assert.equal(TOKEN_SCALE, BigInt(1_000_000));
  assert.equal(TOTAL_SUPPLY, 1_000_000_000);
  assert.equal(priceOf(10_000n, 1_000n), 10_000_000n);
  assert.equal(priceOf(10_000n, 0n), 0n); // never divides by zero
});

test("an empty replay returns the launch state and nothing else", () => {
  const out = replayCurve(10_000n, 1_000n, []);
  assert.equal(out.length, 1);
  assert.equal(out[0].vq, 10_000n);
  assert.equal(out[0].vt, 1_000n);
  assert.equal(out[0].price, priceOf(10_000n, 1_000n));
});

test("replay walks oldest first and prices every fill", () => {
  const out = replayCurve(10_000n, 1_000n, [
    { amount: 100, isBuy: true },
    { amount: 100, isBuy: false },
  ]);
  assert.equal(out.length, 3);
  assert.equal(out[1].vq, 11_112n);
  assert.equal(out[1].vt, 900n);
  assert.equal(out[2].vq, 10_001n);
  assert.equal(out[2].vt, 1_000n);
  // Price only ever rises across a round trip, so the chart cannot draw a
  // loss the contract did not take.
  assert.ok(out[2].price >= out[0].price);
});

test("a zero-amount event is skipped, not counted as a fill", () => {
  const out = replayCurve(10_000n, 1_000n, [{ amount: 0, isBuy: true }]);
  assert.equal(out.length, 1);
});

test("a buy of the whole remaining curve stops without pricing it", () => {
  const out = replayCurve(10_000n, 1_000n, [{ amount: 1_000, isBuy: true }]);
  assert.equal(out.length, 1, "sold-out fill must not push a state");
});

test("the launch dev buy changes every later price, so it must be included", () => {
  const withDev = replayCurve(10_000n, 1_000n, [{ amount: 50, isBuy: true }]);
  const without = replayCurve(10_000n, 1_000n, []);
  assert.notEqual(withDev[withDev.length - 1].price, without[0].price);
});

test("the timeframe buttons and their buckets cannot drift apart", () => {
  assert.deepEqual([...TIMEFRAMES], ["1m", "5m", "15m", "1h", "4h"]);
  assert.deepEqual(
    TIMEFRAMES.map((t) => TIMEFRAME_SECS[t]),
    [60, 300, 900, 3_600, 14_400]
  );
});
