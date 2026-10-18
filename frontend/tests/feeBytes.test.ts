/**
 * Tests for the coin-fee vector the board reads.
 *
 * The contract returns it as `vector<u16>`, which a node renders as an array of
 * numbers; the quote ids beside it are a `vector<u8>` and arrive as a hex string.
 * The board decoded both the same way and turned the array "200,200,…" into the
 * byte 0x20: every coin's listed fee was wrong, two coins charging 2% showed as
 * 0.32%, and the creator page built its earnings estimate on the same number.
 *
 * Run: npm test
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { decodeFeeBps } from "../src/lib/decode.ts";

test("a number array is taken as the fees it is", () => {
  assert.deepEqual(decodeFeeBps([200, 100, 0]), [200, 100, 0]);
  assert.equal(decodeFeeBps([200, 200])[0], 200, "2% must not read as 0.32%");
});

test("numbers arriving as strings are still numbers", () => {
  assert.deepEqual(decodeFeeBps(["200", "30"]), [200, 30]);
});

test("a hex string is decoded byte by byte, for the u8 vectors", () => {
  assert.deepEqual(decodeFeeBps("0x0102ff"), [1, 2, 255]);
});

test("nothing readable reads as nothing, not as a made-up rate", () => {
  assert.deepEqual(decodeFeeBps(undefined), []);
  assert.deepEqual(decodeFeeBps(""), []);
});
