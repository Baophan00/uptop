import test from "node:test";
import assert from "node:assert/strict";

import {
  fromBaseUnits,
  shareOfBalance,
  roundedDisplayAmount,
} from "../src/lib/amounts.ts";

/** Back to base units the way the trade call does: floor, never round up. */
const toBase = (amount: string, decimals: number): bigint =>
  BigInt(Math.floor(Number(amount) * Math.pow(10, decimals)));

test("fromBaseUnits: exact, and trims trailing zeros", () => {
  assert.equal(fromBaseUnits(0n, 6), "0");
  assert.equal(fromBaseUnits(1_000_000n, 6), "1");
  assert.equal(fromBaseUnits(1_234_567n, 6), "1.234567");
  assert.equal(fromBaseUnits(999_999_600_000n, 6), "999999.6");
  assert.equal(fromBaseUnits(1n, 6), "0.000001");
  assert.equal(fromBaseUnits(10_000_000n, 6), "10");
});

test("shareOfBalance: Max asks for the balance exactly, never more", () => {
  // Every one of these balances rounds UP when cut to six significant digits,
  // which is what produced the refused transaction.
  const balances = [999_999_600_000n, 1_234_567_890_000n, 166_268_900_000n, 54_321_987_650n];
  for (const raw of balances) {
    assert.equal(shareOfBalance(raw, 100, 6), fromBaseUnits(raw, 6));
    assert.ok(toBase(shareOfBalance(raw, 100, 6), 6) <= raw, `Max over balance for ${raw}`);
  }
});

test("The old display path is the bug, and it is the rounding that does it", () => {
  // Six significant digits on 999999.6 is 1000000: 0.4 tokens more than held.
  const balance = 999_999.6;
  const shown = roundedDisplayAmount(balance);
  assert.equal(shown, "1000000");
  assert.ok(toBase(shown, 6) > BigInt(Math.floor(balance * 1e6)));
  // ...and the fixed path stays inside the balance.
  assert.ok(toBase(shareOfBalance(999_999_600_000n, 100, 6), 6) <= 999_999_600_000n);
});

test("shareOfBalance: 10/25/75 percent are under the balance too", () => {
  const raw = 1_234_567_890_000n;
  for (const pct of [10, 25, 75]) {
    const part = toBase(shareOfBalance(raw, pct, 6), 6);
    assert.ok(part <= raw, `${pct}% over balance`);
    assert.ok(part <= (raw * BigInt(pct)) / 100n, `${pct}% over its own share`);
  }
});

test("shareOfBalance: a dust balance sizes to nothing, not to a token", () => {
  assert.equal(shareOfBalance(0n, 100, 6), "");
  assert.equal(shareOfBalance(1n, 10, 6), "");
  assert.equal(shareOfBalance(9n, 100, 6), "0.000009");
});
