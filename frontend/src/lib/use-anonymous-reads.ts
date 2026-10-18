"use client";

import { useSyncExternalStore } from "react";
import { keyIsOff, subscribeKeyRetired } from "./api-key";

/**
 * True once the API key has been retired for this page, i.e. every read is
 * running on the node's anonymous budget.
 *
 * A component reads this to decide whether it can still afford its optional,
 * per-row reads (a fee tag, a 24h change). Those are the first things to drop:
 * they cost one call per row, and spending the anonymous budget on them is what
 * leaves the board itself with nothing. The essential reads — the list, a
 * coin's own numbers — are never gated.
 */
export function useAnonymousReads(): boolean {
  return useSyncExternalStore(
    (listener) => subscribeKeyRetired(listener),
    () => keyIsOff(),
    // The server render never knows about the key's fate; assume normal mode so
    // the markup matches the first client render.
    () => false
  );
}
