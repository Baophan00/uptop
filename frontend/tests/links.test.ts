/**
 * Tests for the social-link allowlist in `lib/links.ts`.
 *
 * The rule under test is the one the coin page depends on: a value stored in a
 * coin's metadata may only become an `href` when it is an http(s) URL. A
 * `javascript:` value that got through would execute in the visitor's browser
 * on click, and a bare `x.com/uptop` (the shape the create form has always
 * accepted) must still work.
 *
 * Run: npm test
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { safeHttpUrl, isSafeHttpUrl } from "../src/lib/links.ts";

test("accepts http and https URLs unchanged apart from normalisation", () => {
  assert.equal(safeHttpUrl("https://uptop.fun"), "https://uptop.fun/");
  assert.equal(safeHttpUrl("http://example.com/a?b=1"), "http://example.com/a?b=1");
  assert.equal(safeHttpUrl("https://x.com/uptop"), "https://x.com/uptop");
});

test("normalises bare hosts and paths to https (existing form keeps working)", () => {
  assert.equal(safeHttpUrl("x.com/uptop"), "https://x.com/uptop");
  assert.equal(safeHttpUrl("t.me/uptop"), "https://t.me/uptop");
  assert.equal(safeHttpUrl("//t.me/uptop"), "https://t.me/uptop");
  assert.equal(safeHttpUrl("  www.example.com  "), "https://www.example.com/");
});

test("rejects script and data schemes", () => {
  for (const bad of [
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    " data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "mailto:someone@example.com",
    "blob:https://example.com/0f8f",
  ]) {
    assert.equal(safeHttpUrl(bad), null, `should reject ${bad}`);
    assert.equal(isSafeHttpUrl(bad), false, `isSafeHttpUrl should reject ${bad}`);
  }
});

test("rejects scheme-smuggling behind an allowed scheme", () => {
  // `https://javascript:alert(1)` parses as host `javascript` — no dot, so it
  // is not a real link and must not be rendered.
  assert.equal(safeHttpUrl("https://javascript:alert(1)"), null);
  assert.equal(safeHttpUrl("https://"), null);
  assert.equal(safeHttpUrl("https://localhost:3000"), null);
});

test("rejects empty and whitespace-only values", () => {
  assert.equal(safeHttpUrl(""), null);
  assert.equal(safeHttpUrl("   "), null);
  assert.equal(safeHttpUrl(undefined), null);
  assert.equal(safeHttpUrl(null), null);
});
