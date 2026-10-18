/**
 * A coin's object address, which is what the launchpad writes into its own
 * table. The address is not returned by the create transaction, so the app has
 * to derive it the same way the framework does:
 *
 *   object::create_object_address(source, seed)
 *     = sha3_256(bcs(source) ‖ seed ‖ 0xFE)
 *
 * and the launchpad's seed is the ticker plus a salt, so the address is a
 * function of (creator, ticker, salt) and a ticker can be launched any number of
 * times. Mirrored here in full so the app can name a coin before signing, and so
 * two coins sharing a ticker cannot be confused.
 *
 * `tests/coinAddress.test.ts` checks this against object addresses read from
 * chain, which is what keeps the mirror honest.
 */

import { sha3_256 } from "@noble/hashes/sha3";

/** The framework's domain-separation byte for an object made from a seed. */
const OBJECT_FROM_SEED_SCHEME = 0xfe;

/** An address as the 32 bytes BCS gives the framework. */
export function addressBytes(addr: string): Uint8Array {
  const hex = addr.replace(/^0x/, "").padStart(64, "0");
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** A u64 as BCS writes it: 8 bytes, little-endian. */
function u64Bytes(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  let v = value;
  for (let i = 0; i < 8; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

/** `object::create_object_address`: sha3_256(source ‖ seed ‖ 0xFE). */
export function objectAddress(source: string, seed: Uint8Array): string {
  const src = addressBytes(source);
  const buf = new Uint8Array(src.length + seed.length + 1);
  buf.set(src, 0);
  buf.set(seed, src.length);
  buf[buf.length - 1] = OBJECT_FROM_SEED_SCHEME;
  const digest = sha3_256(buf);
  return "0x" + Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The launchpad's seed for a coin: the ticker followed by the salt. The ticker
 * alone would make the address a function of the creator's whole history, so a
 * ticker a wallet had ever used could never be used again by that wallet.
 */
export function coinSeed(symbol: string, salt: bigint): Uint8Array {
  const ticker = new TextEncoder().encode(symbol);
  const s = u64Bytes(salt);
  const seed = new Uint8Array(ticker.length + s.length);
  seed.set(ticker, 0);
  seed.set(s, ticker.length);
  return seed;
}

/** The address a launch with this (creator, ticker, salt) will occupy. */
export function coinAddress(
  creator: string,
  symbol: string,
  salt: bigint
): string {
  return objectAddress(creator, coinSeed(symbol, salt));
}

/**
 * A u64 from the browser's CSPRNG. Two launches of the same ticker by the same
 * wallet differ only by this, so it has to be unguessable enough never to repeat.
 */
export function randomSalt(): bigint {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let salt = 0n;
  for (const b of bytes) salt = (salt << 8n) | BigInt(b);
  return salt;
}
