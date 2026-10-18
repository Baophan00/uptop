"use client";

import { NetworkWarning, useNetworkBlock } from "@/lib/aptos";

/**
 * The testnet warning, as a strip above the nav bar on a phone.
 *
 * It is rendered here — at the top level of the shell, as a sibling of the
 * sidebar — rather than inside the wallet slot, which is where it used to live.
 *
 * Measured on an iPhone viewport (390×844), 2026-10-12: in that slot it
 * inherited the slot's own width rules, `.sidebar-wallet > div:not(.w-52)
 * { max-width: 9rem }`, which outrank the `.sidebar-wallet .net-warn` rule that
 * was supposed to turn it into a full-width strip. It collapsed to 144px and, in
 * the reported screenshot, to a one-word-per-line column that ran down over the
 * hero and the cards. A fixed element at the top level of the shell has no such
 * ancestor, so the strip keeps the full width it asks for.
 *
 * The desktop copy stays inside the sidebar; globals.css shows one or the other,
 * never both, so the sentence is not read twice.
 */
export default function NetworkStrip() {
  const blocked = useNetworkBlock();

  if (!blocked) return null;

  return (
    <div className="net-warn-strip">
      <NetworkWarning />
    </div>
  );
}
