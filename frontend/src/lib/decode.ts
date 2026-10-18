/**
 * Small decoders for the shapes a node hands back.
 *
 * Kept in a module of its own, with no imports: these run in the browser and
 * they are also the functions the tests can load directly, which is how the
 * fee-vector bug below gets pinned instead of returning.
 */

/**
 * `vector<u8>` is serialised by the REST layer as one hex string, not an array.
 */
export function hexBytesToNumbers(hex: string): number[] {
  const h = String(hex ?? "").replace(/^0x/, "");
  const out: number[] = [];
  for (let i = 0; i + 1 < h.length; i += 2) {
    out.push(parseInt(h.slice(i, i + 2), 16));
  }
  return out;
}

/**
 * A coin-fee vector, in bps.
 *
 * `coins_page` returns it as `vector<u16>`, which a node renders as an array of
 * numbers. The quote ids beside it are a `vector<u8>` and arrive as a hex string
 * instead. Both shapes are read here, because decoding the first as the second
 * read "200,200,…" two characters at a time and turned a coin charging 2% into
 * one charging 0.32%.
 */
export function decodeFeeBps(raw: unknown): number[] {
  if (Array.isArray(raw)) return raw.map((v) => Number(v) || 0);
  return hexBytesToNumbers(String(raw ?? ""));
}
