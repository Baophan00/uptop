"use client";

import { CONTRACT_ADDRESS, EXPLORER_NETWORK, FULLNODE_ENDPOINT, LAUNCHPAD_MODULE } from "./config";

/**
 * The custody account: the one address that holds every graduated coin's pool,
 * and every staker's principal.
 *
 * Read from the on-chain `Vault` resource, never written down here. The address
 * is derived from the package address, so a hardcoded copy would go stale on the
 * next deployment and point a public "check it yourself" link at an account that
 * holds nothing.
 */
let cached: Promise<string | null> | null = null;

export function fetchCustodyAddress(): Promise<string | null> {
  if (cached) return cached;
  cached = (async () => {
    try {
      const res = await fetch(
        `${FULLNODE_ENDPOINT}/accounts/${CONTRACT_ADDRESS}/resource/${CONTRACT_ADDRESS}::${LAUNCHPAD_MODULE}::Vault`
      );
      if (!res.ok) return null;
      const body = (await res.json()) as { data?: { signer_cap?: { account?: unknown } } };
      const account = body?.data?.signer_cap?.account;
      return typeof account === "string" && account.startsWith("0x") ? account : null;
    } catch {
      return null;
    }
  })();
  return cached;
}

/** The explorer page for an account, on the chain this build runs on. */
export function explorerAccountUrl(address: string): string {
  return `https://explorer.aptoslabs.com/account/${address}?network=${EXPLORER_NETWORK}`;
}
