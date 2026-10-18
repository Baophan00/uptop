"use client";

import { useState } from "react";
import { useWallet } from "@aptos-labs/wallet-adapter-react";
import { WalletButton, WalletLogout, NetworkWarning } from "@/lib/aptos";
import ProfilePanel from "./ProfilePanel";
import { useProfile } from "@/lib/profile";

/**
 * Everything in the sidebar that needs a wallet: the network badge, the connect
 * button and the profile panel.
 *
 * It lives in its own file on purpose. The shell (Header) is part of the layout
 * shared by every page, and a static import of the wallet adapter from there
 * dragged the Aptos SDK and a multi megabyte WebAssembly blob into the first
 * load of every page, including the ones that never connect. Loaded from here,
 * the shell no longer carries it.
 */
export default function HeaderWallet({ collapsed }: { collapsed: boolean }) {
  const { connected, account, network } = useWallet();
  const [profileOpen, setProfileOpen] = useState(false);
  const address = account?.address?.toString() ?? "";
  /** The connected wallet's profile, so the sidebar shows the name once the
   *  wallet has set one. Falls back to the shortened address. */
  const me = useProfile(address);

  // Prefer the adapter's network state; fall back to the account's chain id.
  // The label must reflect the wallet's real chain: a green "Testnet" badge
  // over a mainnet wallet would imply trades work when they cannot.
  const chainId = network?.chainId ?? (account as any)?.chainId;
  const networkKnown = network?.name !== undefined || chainId !== undefined;
  // Treat "not connected" and "network not reported yet" as testnet (the chain
  // the app runs on) rather than flashing a false warning.
  const isTestnet =
    !connected ||
    !networkKnown ||
    network?.name === "testnet" ||
    String(chainId) === "2";
  const networkLabel = connected
    ? String(chainId) === "2" || network?.name === "testnet"
      ? "Testnet"
      : network?.name
        ? network.name.charAt(0).toUpperCase() + network.name.slice(1)
        : `Chain ${chainId ?? "?"}`
    : "Testnet";

  return (
    <>
      <div className="flex items-center justify-between px-2 py-1.5">
        {!collapsed && (
          <span className="text-[10px] uppercase tracking-wider text-[var(--text-dim)]">
            Network
          </span>
        )}
        <span
          className={`flex items-center gap-1.5 text-xs font-medium ${
            isTestnet ? "text-[var(--buy)]" : "text-yellow-500"
          }`}
        >
          <span
            className={`h-1.5 w-1.5 rounded-full ${isTestnet ? "bg-[var(--buy)]" : "bg-yellow-500"}`}
          />
          {!collapsed && networkLabel}
        </span>
      </div>

      {!connected ? (
        <WalletButton collapsed={collapsed} />
      ) : (
        <>
          <div className="wallet-connect-row">
            {!collapsed && (
              <span className="wallet-mark wallet-label" aria-hidden="true">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/aptos-coin.svg" alt="" />
              </span>
            )}
            {/* Opens the account panel. Shows the wallet's own profile name, or
                the shortened address until it has set one. */}
            <button
              onClick={() => setProfileOpen(true)}
              title={collapsed ? address : undefined}
              className="wallet-account"
            >
              <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-[var(--buy)]" />
              <span
                className={`truncate ${me?.name?.trim() ? "font-medium" : "font-mono text-[0.8rem]"}`}
              >
                {me?.name?.trim() || `${address.slice(0, 6)}…${address.slice(-4)}`}
              </span>
            </button>
            <WalletLogout />
          </div>
          {!collapsed && <NetworkWarning />}
        </>
      )}

      <ProfilePanel open={profileOpen} onClose={() => setProfileOpen(false)} />
    </>
  );
}
