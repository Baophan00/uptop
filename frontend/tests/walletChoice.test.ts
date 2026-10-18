/**
 * Tests for the Connect-tap decision in `lib/wallet-choice.ts`.
 *
 * The bug these pin down: the adapter exposes opt-in entries named "Petra" and
 * "OKX" that are placeholders with `readyState: "NotDetected"`, and
 * wallet-adapter-core's `connect()` returns quietly for a wallet that is not
 * installed (on a phone it takes its redirect branch and returns as well). So
 * choosing one of those made a tap on Connect do nothing, silently, with no
 * message — reported from an iPhone as "it keeps loading, it won't connect".
 *
 * Run: npm test
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  canOpenWalletApp,
  cannotConnectHere,
  hasInjectedWallet,
  isPhoneBrowser,
  noAnswerMessage,
  noWalletMessage,
  pickWallet,
  type AdapterWallet,
} from "../src/lib/wallet-choice.ts";

const placeholder = (name: string): AdapterWallet => ({
  name,
  readyState: "NotDetected",
});
const installed = (name: string): AdapterWallet => ({
  name,
  readyState: "Installed",
});

test("a placeholder entry is never picked, on a phone or on a desktop", () => {
  const list = [placeholder("Petra"), placeholder("OKX")];
  assert.equal(pickWallet(list, false), null);
  assert.equal(pickWallet(list, true), null);
});

test("an installed wallet is picked, in preference order", () => {
  const list = [installed("OKX"), installed("Petra")];
  assert.equal(pickWallet(list, false)?.name, "Petra");
});

test("an installed wallet wins over a wallet that is only reachable by app", () => {
  const list: AdapterWallet[] = [
    { name: "Nightly", readyState: "NotDetected", deeplinkProvider: () => "x" },
    installed("OKX"),
  ];
  assert.equal(pickWallet(list, true)?.name, "OKX");
});

test("an installed wallet the preference list does not name is still used", () => {
  const list = [installed("SomeOtherWallet")];
  assert.equal(pickWallet(list, true)?.name, "SomeOtherWallet");
});

test("on a phone, a wallet that can open its own app is still handed to the core", () => {
  const list: AdapterWallet[] = [
    { name: "Petra", readyState: "NotDetected", openInMobileApp: () => "petra://" },
  ];
  assert.equal(pickWallet(list, true)?.name, "Petra");
  assert.equal(canOpenWalletApp(list[0]), true);
  // The same entry on a desktop is nothing the page can use.
  assert.equal(pickWallet(list, false), null);
});

test("an empty list is not a pick", () => {
  assert.equal(pickWallet([], true), null);
  assert.equal(pickWallet(undefined, true), null);
});

test("a phone is recognised, including an iPad hiding behind a Mac user agent", () => {
  assert.equal(
    isPhoneBrowser("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1"),
    true
  );
  assert.equal(isPhoneBrowser("Mozilla/5.0 (Linux; Android 14) Chrome/130 Mobile"), true);
  assert.equal(isPhoneBrowser("Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)"), true);
  // iPadOS 13+: desktop user agent, touch screen.
  assert.equal(isPhoneBrowser("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Safari/605", 5), true);
  assert.equal(isPhoneBrowser("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Chrome/130", 0), false);
  assert.equal(isPhoneBrowser("Mozilla/5.0 (Windows NT 10.0) Chrome/130"), false);
  assert.equal(isPhoneBrowser(undefined), false);
});

test("hasInjectedWallet reads the globals an Aptos wallet writes", () => {
  assert.equal(hasInjectedWallet(undefined), false);
  assert.equal(hasInjectedWallet({}), false);
  assert.equal(hasInjectedWallet({ aptos: {} }), true);
  assert.equal(hasInjectedWallet({ okxwallet: {} }), true);
  assert.equal(hasInjectedWallet({ nightly: {} }), true);
});

test("a phone with nothing injected is answered at once, anything else waits", () => {
  const iphone =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1";
  const android = "Mozilla/5.0 (Linux; Android 14) Chrome/140 Mobile";
  const desktop = "Mozilla/5.0 (Windows NT 10.0) Chrome/140";

  // Nothing can be injected into a phone's own browser, so there is nothing to
  // wait for, and the tap must not sit on "Connecting…".
  assert.equal(cannotConnectHere(iphone, 5, {}), true);
  assert.equal(cannotConnectHere(android, 5, {}), true);
  // A wallet that IS in the page is worth the wait, phone or not.
  assert.equal(cannotConnectHere(iphone, 5, { aptos: {} }), false);
  assert.equal(cannotConnectHere(android, 5, { okxwallet: {} }), false);
  // A desktop is never answered early: its wallet list lands a moment later.
  assert.equal(cannotConnectHere(desktop, 0, {}), false);
});

test("both messages name a next step and obey the copy rules", () => {
  const phone = noWalletMessage(true);
  const desktop = noWalletMessage(false);
  const silent = noAnswerMessage();

  assert.match(phone, /wallet app/i);
  assert.match(desktop, /Install Petra/);
  assert.match(silent, /Petra/);

  // The project's copy rule: no em dash and no middle dot in displayed text.
  for (const msg of [phone, desktop, silent]) {
    assert.ok(!msg.includes("—"), `em dash in: ${msg}`);
    assert.ok(!msg.includes("·"), `middle dot in: ${msg}`);
  }
});
