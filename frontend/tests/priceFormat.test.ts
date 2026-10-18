import test from "node:test";
import assert from "node:assert/strict";

import {
  decimalBelowOne,
  formatAmount,
  formatPriceAt,
  priceDecimals,
} from "../src/lib/config.ts";

/**
 * One shape for every row of a price column. The bug this guards against is a
 * price below 1e-6 printing as `1.00e-8` while the row beside it printed
 * `0.00001242`: same column, two notations, and the reader has to convert one
 * of them in their head to compare.
 */
test("decimalBelowOne: plain decimals, never exponent notation", () => {
  assert.equal(decimalBelowOne(0.00001242), "0.00001242");
  assert.equal(decimalBelowOne(1e-8), "0.00000001");
  assert.equal(decimalBelowOne(0.5), "0.5");
  assert.equal(decimalBelowOne(0.000000123456), "0.000000123456");
  assert.equal(decimalBelowOne(0.00000001), "0.00000001");
  // Trailing zeros are dropped, so the digits shown are the value's own.
  assert.equal(decimalBelowOne(0.00010000), "0.0001");
});

test("decimalBelowOne: no output ever contains an exponent", () => {
  for (const v of [1e-5, 1e-6, 1e-7, 1e-8, 1e-9, 1e-10, 1e-11, 2.5e-9, 9.99e-7]) {
    const text = decimalBelowOne(v);
    assert.ok(!/e/i.test(text), `${v} printed as ${text}`);
    assert.ok(text.startsWith("0."), `${v} printed as ${text}`);
  }
});

test("formatAmount: small quote amounts read as decimals too", () => {
  assert.equal(formatAmount(0.00001242), "0.00001242");
  assert.equal(formatAmount(0.5), "0.5");
  assert.equal(formatAmount(1234), "1.23K");
  assert.equal(formatAmount(2_500_000), "2.50M");
  for (const v of [1e-6, 1e-8, 3.3e-7]) {
    const text = formatAmount(v);
    assert.ok(!/e/i.test(text), `${v} printed as ${text}`);
  }
});

/**
 * The rule the price column runs on: four significant digits at a precision
 * fixed by the COIN, not by the row. The bug this guards against is one buy
 * whose price printed in two shapes as it settled — and two rows of the same
 * coin, one short and one long, in the same column.
 */
test("priceDecimals: the precision comes from the coin's own price", () => {
  assert.equal(priceDecimals(2.64924e-7), 10); // 6 zeros + 4 digits
  assert.equal(priceDecimals(0.5), 4);
  assert.equal(priceDecimals(1), 3);
  assert.equal(priceDecimals(25), 2);
  assert.equal(priceDecimals(1234), 0);
  // Nothing read: a sane middle band, never a crash.
  assert.equal(priceDecimals(0), 8);
  assert.equal(priceDecimals(Number.NaN), 8);
});

test("formatPriceAt: the worked examples agree with the rule", () => {
  const coin = 2.64924e-7;
  const dp = priceDecimals(coin);
  assert.equal(formatPriceAt(0.000000264924, dp), "0.0000002649");
  assert.equal(formatPriceAt(0.000000267495, dp), "0.0000002675");
  assert.equal(formatPriceAt(0.0000000931328, dp), "0.0000000931");
  // Padded, not trimmed: a shorter price keeps the column's width.
  assert.equal(formatPriceAt(0.000000004, dp), "0.0000000040");
  assert.equal(formatPriceAt(0.5, priceDecimals(0.5)), "0.5000");
  assert.equal(formatPriceAt(25, priceDecimals(25)), "25.00");
  assert.equal(formatPriceAt(1, priceDecimals(1)), "1.000");
  assert.equal(formatPriceAt(1234, priceDecimals(1234)), "1234");
});

test("formatPriceAt: every row of one coin is the same width", () => {
  const coin = 2.64924e-7;
  const dp = priceDecimals(coin);
  const rows = [2.64924e-7, 9.31328e-8, 4e-9, 3.1e-7, 1.2e-8, 2.99e-7];
  const widths = rows.map((p) => formatPriceAt(p, dp).length);
  assert.equal(new Set(widths).size, 1, widths.join(","));
});

test("formatPriceAt: a missing price says so, and never prints a zero", () => {
  assert.equal(formatPriceAt(0, 10), "—");
  assert.equal(formatPriceAt(Number.NaN, 10), "—");
  assert.equal(formatPriceAt(-1, 10), "—");
  // Smaller than the column can print: a floor, not a zero.
  assert.equal(formatPriceAt(1e-13, 10), "<0.0000000001");
});

test("formatPriceAt: no output ever contains an exponent", () => {
  for (const v of [1e-5, 1e-8, 1e-11, 2.5e-9, 9.99e-7]) {
    const text = formatPriceAt(v, priceDecimals(v));
    assert.ok(!/e/i.test(text), `${v} printed as ${text}`);
  }
});
