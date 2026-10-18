import test from "node:test";
import assert from "node:assert/strict";

import {
  mergeTradeRows,
  sameTrade,
  SAME_FILL_WINDOW_SEC,
  type TradeRowLike,
} from "../src/lib/trades.ts";

const row = (o: Partial<TradeRowLike> = {}): TradeRowLike => ({
  id: "x",
  type: "buy",
  trader: "0xA",
  amount: 11_200_000 * 1e6,
  price: 1.25594e-7,
  timestamp: 1000,
  ...o,
});

/**
 * The bug: one submitted buy appeared as two rows — the optimistic row plus the
 * chain's own — with the estimated price on one and the settled price on the
 * next, so the same order read as two orders at two prices.
 */
test("one buy is one row: the settled row replaces the optimistic estimate", () => {
  const pending = [row({ id: "pending-1", price: 1.2e-7, pending: true })];
  const indexed = [row({ id: "oc-1", price: 1.25594e-7, timestamp: 1001 })];
  const rows = mergeTradeRows(pending, [], indexed);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, "oc-1");
  assert.notEqual(rows[0].pending, true);
});

test("the venue's copy and the contract's copy of one fill collapse to one row", () => {
  const venue = [row({ id: "v-1", price: 0, timestamp: 1000 })];
  const indexed = [row({ id: "c-1", price: 1.25594e-7, timestamp: 1001 })];
  const rows = mergeTradeRows([], venue, indexed);
  assert.equal(rows.length, 1);
  // The row that carries a price is the one worth showing.
  assert.equal(rows[0].id, "c-1");
});

test("genuinely different fills stay separate", () => {
  const sameWallet = row({ id: "a", trader: "0xA" });
  const otherWallet = row({ id: "b", trader: "0xB" });
  const otherSize = row({ id: "c", trader: "0xA", amount: 50_000_000 * 1e6 });
  assert.equal(mergeTradeRows([], [], [sameWallet, otherWallet, otherSize]).length, 3);
});

test("another wallet's fill never retires or hides a pending row", () => {
  const pending = [row({ id: "p", pending: true })];
  const indexed = [row({ id: "other", trader: "0xB", timestamp: 1001 })];
  assert.equal(sameTrade(pending[0], indexed[0]), false);
  assert.equal(mergeTradeRows(pending, [], indexed).length, 2);
});

test("a fill from outside the window is a different fill", () => {
  const a = row({ id: "a", timestamp: 1000 });
  const b = row({ id: "b", timestamp: 1000 + SAME_FILL_WINDOW_SEC + 1 });
  assert.equal(sameTrade(a, b), false);
});

test("an optimistic row matches its settlement even when slippage moved the size", () => {
  const pending = [row({ id: "p", amount: 10_000_000 * 1e6, pending: true })];
  const indexed = [row({ id: "real", amount: 9_400_000 * 1e6, timestamp: 1005 })];
  assert.equal(sameTrade(pending[0], indexed[0]), true);
  assert.equal(mergeTradeRows(pending, [], indexed).length, 1);
});

test("rows come back newest first", () => {
  const rows = mergeTradeRows(
    [],
    [],
    [row({ id: "old", timestamp: 900 }), row({ id: "new", timestamp: 2000 })]
  );
  assert.deepEqual(
    rows.map((r) => r.id),
    ["new", "old"]
  );
});
