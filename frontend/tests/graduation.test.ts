/**
 * Tests for the pair dials and the graduation target the create preview shows.
 *
 * The Move module carries one dial per pair (`virtual_quote_per_decade`, mirrored
 * here as `virtualQuotePerDecade`): an APT pair raises 15 000.7326 APT, a dollar
 * pair exactly 12 000 USDC. Both figures are verified against the live package —
 * `migration_threshold()` returns 1500073260074 and
 * `sellout_quote_for_pair(2, usdc)` returns 12000000000 — so this file fails if a
 * constant is ever changed on one side only, instead of letting the interface
 * promise a number the chain will not take.
 *
 * Run: npm test
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  QUOTE_APT_ID,
  QUOTE_FA_ID,
  VIRTUAL_QUOTE_PER_DECADE,
  VIRTUAL_QUOTE_PER_DECADE_FA,
  graduationQuoteBase,
  graduationQuoteUnits,
  virtualQuotePerDecade,
} from "../src/lib/config.ts";

test("the two pairs carry their own curve dial", () => {
  assert.equal(VIRTUAL_QUOTE_PER_DECADE, 5_119);
  assert.equal(VIRTUAL_QUOTE_PER_DECADE_FA, 4_095);
  assert.equal(virtualQuotePerDecade(QUOTE_APT_ID), 5_119);
  assert.equal(virtualQuotePerDecade(QUOTE_FA_ID), 4_095);
});

test("the APT pair graduates at 15 000.7326 APT", () => {
  // Base units, 8 decimals: exactly what `migration_threshold()` returns for the
  // APT pair, and what the Stats row prints.
  assert.equal(graduationQuoteBase(QUOTE_APT_ID, 8), 1_500_073_260_074n);
  assert.equal(graduationQuoteUnits(QUOTE_APT_ID, 8).toFixed(4), "15000.7326");
  assert.equal(graduationQuoteUnits(QUOTE_APT_ID, 8).toFixed(2), "15000.73");
});

test("a dollar pair graduates at exactly 12 000 USDC", () => {
  // 6 decimals, the shape USDC and USDt both have on chain.
  assert.equal(graduationQuoteBase(QUOTE_FA_ID, 6), 12_000_000_000n);
  assert.equal(graduationQuoteUnits(QUOTE_FA_ID, 6), 12_000);
  // And a whole number at ANY FA decimals: the decimals cancel, so an
  // 8-decimal or 18-decimal dollar asset reads the same 12 000.
  assert.equal(graduationQuoteUnits(QUOTE_FA_ID, 8), 12_000);
  assert.equal(graduationQuoteUnits(QUOTE_FA_ID, 18), 12_000);
});

test("the target follows the pair, never the decimals", () => {
  // The regression this guards: 8 decimals is not a synonym for the APT pair, so
  // a dollar asset with 8 decimals must not inherit the APT figure.
  assert.notEqual(graduationQuoteUnits(QUOTE_FA_ID, 8), graduationQuoteUnits(QUOTE_APT_ID, 8));
  assert.equal(graduationQuoteUnits(QUOTE_FA_ID, 8), 12_000);
  // Nothing else moved: the APT figure is still the one the site has shipped.
  assert.equal(graduationQuoteUnits(QUOTE_APT_ID, 8), 15_000.73260074);
});
