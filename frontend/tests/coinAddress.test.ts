/**
 * Tests for the coin-address mirror in `lib/coinAddress.ts`.
 *
 * The create transaction does not return the new coin's address, so the app
 * derives it with the framework's own rule — sha3_256(source ‖ seed ‖ 0xFE) —
 * and a wrong mirror means the app names the wrong coin: it would send the user
 * to somebody else's token page right after launching. The vectors below are
 * object addresses READ FROM CHAIN (Aptos testnet, package
 * 0x49059c6b…::launchpad), each created from the creator and ticker shown, so
 * this test is anchored to the chain rather than to another copy of the formula.
 *
 * Run: npm test
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  addressBytes,
  objectAddress,
  coinSeed,
  coinAddress,
} from "../src/lib/coinAddress.ts";

/** [creator, ticker, the object address that launch produced] — from chain. */
const CHAIN_VECTORS: [string, string, string][] = [
  ["0x49059c6b870a110318bf9ce58577c52bacba700127addf907076f7d9b812f320", "SMK150", "0xc3b48ea565987535fcb6546fea42b1c93fe0359316575cf2b71355942981436e"],
  ["0xd8d04850ad1dac2d802465e357cecd6ba80a6346a2204507087501d85d80f0e7", "DOGEASDASD", "0x392eb1c133f053b354d00aace1f335fa23fb82579314b15e5a854b9fa3f3195f"],
  ["0x49059c6b870a110318bf9ce58577c52bacba700127addf907076f7d9b812f320", "BUYDEMO1", "0xc384fdc7f609b84dc0a9b32c2eaf59085accb410b455273ff55030682c14e091"],
  ["0xd8d04850ad1dac2d802465e357cecd6ba80a6346a2204507087501d85d80f0e7", "DOGEASDAS", "0x872646eb6538d8ba3ad83839b252f42153580ce57e0c6a66568a12d240b02b3a"],
  ["0xd8d04850ad1dac2d802465e357cecd6ba80a6346a2204507087501d85d80f0e7", "DOGE1", "0x74f163e0700465c5ad40a6f60af315ece9e23219ba9135ff7733e373afa38628"],
  ["0x2fcfd32405abf44577a2bc2d4b70ca1e64c8093a00c35e86cf4f296ee9dd479e", "FLOP", "0xa816b138174579f9389848ef17ae9fc3dbc178e0638ae0566626b48f5a54f861"],
  ["0x2fcfd32405abf44577a2bc2d4b70ca1e64c8093a00c35e86cf4f296ee9dd479e", "KK", "0xc62a2e65651347cc091cf097d484a85cb2c51628ec293d88e6b27ee04cef4ad2"],
  ["0x2fcfd32405abf44577a2bc2d4b70ca1e64c8093a00c35e86cf4f296ee9dd479e", "CHOG", "0x596b9c9b7d111a6f5c173aa66389e41388085c1a3c8fbb1f29f87b38802c7361"],
  ["0x2fcfd32405abf44577a2bc2d4b70ca1e64c8093a00c35e86cf4f296ee9dd479e", "APT", "0x1687334f58bd7461db7646644b7655b0774a1a45fd2fd2a9efa2f6a043eaa0dc"],
  ["0xd8d04850ad1dac2d802465e357cecd6ba80a6346a2204507087501d85d80f0e7", "AI", "0x175bc0caff9d87ca3c0c508a782fb97200303b05186aaa3f2f002fa5ddf2b9a5"],
];

test("the framework rule reproduces every coin address read from chain", () => {
  for (const [creator, ticker, token] of CHAIN_VECTORS) {
    // Those coins were launched with the ticker alone as the seed, before the
    // salt existed, so the seed here is the bare ticker bytes.
    const seed = new TextEncoder().encode(ticker);
    assert.equal(
      objectAddress(creator, seed),
      token,
      `${ticker} launched by ${creator}`
    );
  }
});

test("an address is 32 bytes whatever form it is written in", () => {
  // A short address must be left-padded, not hashed as typed: reading it that
  // way would silently derive a different object.
  assert.deepEqual(
    Array.from(addressBytes("0x1")),
    [...new Array(31).fill(0), 1]
  );
});

test("the seed is the ticker followed by the salt, little-endian", () => {
  // 0x0102030405060708 little-endian is 08 07 06 05 04 03 02 01.
  const seed = coinSeed("DOGE", 0x0102030405060708n);
  assert.deepEqual(
    Array.from(seed),
    [68, 79, 71, 69, 8, 7, 6, 5, 4, 3, 2, 1]
  );
  // A zero salt is still eight bytes: it must not collapse to the bare ticker,
  // which is the address that used to be occupied.
  assert.equal(coinSeed("DOGE", 0n).length, 12);
});

test("the same ticker with different salts is two different coins", () => {
  const creator = "0xd8d04850ad1dac2d802465e357cecd6ba80a6346a2204507087501d85d80f0e7";
  const a = coinAddress(creator, "DOGE", 1n);
  const b = coinAddress(creator, "DOGE", 2n);
  assert.notEqual(a, b);
});

test("the salted address matches the value the chain code produces", () => {
  // Cross-checked against the Move side's object::create_object_address with
  // the same seed: creator 0xd8d04850…, ticker DOGE, salt 1.
  assert.equal(
    coinAddress(
      "0xd8d04850ad1dac2d802465e357cecd6ba80a6346a2204507087501d85d80f0e7",
      "DOGE",
      1n
    ),
    "0x00ef7219fd37423e600b822ed555998d8f558c25ac6439d063549c00fb4cbe8b"
  );
});
