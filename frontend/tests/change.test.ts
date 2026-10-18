/**
 * Tests for the change a coin's price is shown with.
 *
 * The number a reader sees on a row and on the stat card comes from these three
 * functions, so the two things that matter are pinned here: the sign the reader
 * reads ("-10%", not "10%" and not "-0%"), and the colour it comes in — buys
 * green, sells red, flat dim. A coin that fell must never paint itself green.
 *
 * Run: npm test
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { changeAccent, changePct, formatChange } from "../src/lib/curve.ts";

test("a rise and a fall are both percentages of the reference", () => {
  assert.equal(changePct(100, 110), 10);
  assert.equal(changePct(100, 90), -10);
  // A price on a curve is a small number with a lot of digits, so the tiny
  // float drift is allowed here and nowhere: the value, not its last bit.
  assert.ok(Math.abs(changePct(0.000005, 0.0000055) - 10) < 1e-9);
});

test("a change with nothing to compare against is flat, not invented", () => {
  assert.equal(changePct(0, 500), 0, "no reference price");
  assert.equal(changePct(100, NaN), 0);
  assert.equal(changePct(NaN, 100), 0);
  assert.equal(changePct(-5, 100), 0, "a negative price is not a reference");
});

test("the sign is written, and one decimal is enough", () => {
  assert.equal(formatChange(10), "+10.0%");
  assert.equal(formatChange(-10), "-10.0%");
  assert.equal(formatChange(0), "0.0%");
  assert.equal(formatChange(0.004), "+0.0%", "a microscopic move is not '-'");
  assert.equal(formatChange(-0.004), "-0.0%");
  assert.equal(formatChange(Infinity), "0.0%");
});

test("a fall is red, a rise is green, flat is dim", () => {
  assert.equal(changeAccent(10), "var(--buy)");
  assert.equal(changeAccent(-10), "var(--sell)");
  assert.equal(changeAccent(0), "var(--text-dim)");
  assert.equal(changeAccent(-0.0001), "var(--sell)", "any fall is a fall");
});
