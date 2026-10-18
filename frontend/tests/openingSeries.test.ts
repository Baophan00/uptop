/**
 * Tests for the flat line a never-traded coin draws.
 *
 * A coin launched without an opening buy has no fills at all, and the page used
 * to show an empty box reading "No trades yet" — a fresh launch looked broken
 * until somebody bought. The market cap really has been its opening number the
 * whole time, so the chart draws that: two points, creation to now, no invented
 * movement. These tests pin the honest version of that, including the cases
 * where there is no honest number to draw.
 *
 * Run: npm test
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { openingFlatSeries } from "../src/lib/curve.ts";

const VT0 = 1_073_000_000_000_000n; // VIRTUAL_TOKEN_INIT
const APT_VQ0 = 5_119n * 10n ** 8n; // the APT pair dial, 8 decimals
const USDC_VQ0 = 4_095n * 10n ** 6n; // the dollar pair dial, 6 decimals
const NOW = 1_800_000_000;

test("a never-traded coin draws creation to now, flat", () => {
  const created = NOW - 240; // four minutes old
  const pts = openingFlatSeries(APT_VQ0, VT0, 8, 60, NOW, created);

  assert.equal(pts.length, 2);
  assert.ok(pts[0].time < pts[1].time, "times must increase for the chart");
  assert.equal(pts[0].time, Math.floor(created / 60) * 60, "starts at creation");
  assert.equal(pts[1].time, Math.floor(NOW / 60) * 60, "reaches the current bucket");
  // Nothing traded, so the line is flat: same price, same market cap.
  assert.equal(pts[0].price, pts[1].price);
  assert.equal(pts[0].mcap, pts[1].mcap);
  // And the number is the real opening market cap, not a placeholder:
  // VQ 5 119 → ~4 770 APT.
  assert.ok(Math.abs(pts[0].mcap - 4_770.7) < 1, `opening mcap ${pts[0].mcap}`);
});

test("a dollar pair draws its own opening market cap", () => {
  const pts = openingFlatSeries(USDC_VQ0, VT0, 6, 60, NOW, NOW - 60);
  // VQ 4 095 → ~3 817 USDC, the 20% lower opening the pair dial buys.
  assert.ok(Math.abs(pts[0].mcap - 3_816.4) < 1, `opening mcap ${pts[0].mcap}`);
});

test("an unknown creation time still gives a line, one bucket back", () => {
  const pts = openingFlatSeries(APT_VQ0, VT0, 8, 60, NOW, 0);
  assert.equal(pts.length, 2);
  assert.equal(pts[0].time, Math.floor(NOW / 60) * 60 - 60);
  assert.ok(pts[0].time < pts[1].time);
});

test("a coin created in the current bucket is not given two equal times", () => {
  // Same bucket: the start is pulled back so the chart never receives a
  // duplicate timestamp, which lightweights reject.
  const pts = openingFlatSeries(APT_VQ0, VT0, 8, 60, NOW, NOW);
  assert.equal(pts[0].time, Math.floor(NOW / 60) * 60 - 60);
  assert.equal(pts[1].time, Math.floor(NOW / 60) * 60);
});

test("no reserves means no chart, never a made-up point", () => {
  assert.deepEqual(openingFlatSeries(0n, VT0, 8, 60, NOW, NOW - 60), []);
  assert.deepEqual(openingFlatSeries(APT_VQ0, 0n, 8, 60, NOW, NOW - 60), []);
  // A bucket length of zero cannot be drawn either.
  assert.deepEqual(openingFlatSeries(APT_VQ0, VT0, 8, 0, NOW, NOW - 60), []);
});
