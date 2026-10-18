"use client";

/**
 * The wallet stack, loaded late (see lib/wallet-late.tsx) and therefore its own
 * chunk, the largest one in the build.
 *
 * Kept here as a note for the next person looking at a "This page couldn't
 * load" report: this file's chunk is the one that goes missing when a deploy
 * publishes the HTML before the upload finishes, because it is over a megabyte
 * and lands last. Both halves of that are now handled — the deploy uploads the
 * new assets before the new pages (scripts/deploy.sh), and the app repairs a
 * chunk that 404d and reloads itself (wallet-late.tsx) — so if this file changes
 * hash, the names below change with it and any device still holding the old 404
 * simply never asks for the old name again.
 */

import { Aptos, AptosConfig, Network } from "@aptos-labs/ts-sdk";
import { AptosWalletAdapterProvider, useWallet } from "@aptos-labs/wallet-adapter-react";
import { useRef, useState, useEffect } from "react";
import { createPortal } from "react-dom";
import {
  EXPLORER_NETWORK,
  FULLNODE_ENDPOINT,
  IS_MAINNET,
  NETWORK_LABEL,
  NETWORK_NAME,
} from "./config";
import {
  canOpenWalletApp,
  cannotConnectHere,
  hasInjectedWallet,
  isPhoneBrowser,
  noAnswerMessage,
  noWalletMessage,
  pickWallet,
  WALLET_LINKS,
} from "./wallet-choice";
import { takeConnectRequest } from "./wallet-layer";

const config = new AptosConfig({
  network: Network.TESTNET,
  fullnode: FULLNODE_ENDPOINT,
  // Deliberately no API_KEY here. The SDK client is built once at module load,
  // and a key attached here cannot be retired mid-session the way `view.ts` and
  // `indexer.ts` retire theirs. A key whose organization credit is spent makes
  // `waitForTransaction` fail with 429 AFTER a transaction was already sent,
  // which reads to the user as a failed trade. The SDK is used for exactly one
  // call, so it stays anonymous and skips that failure mode entirely.
});
const aptos = new Aptos(config);

/**
 * How long the connect button waits for the wallet extension to answer before
 * giving up and handing control back to the user. A wallet that never opens its
 * approval prompt (locked extension, backgrounded service worker, a stale
 * injected provider) would otherwise leave the button on "Connecting…" with no
 * way out. Kept short on purpose: nothing on a phone can answer for this long,
 * and the button is the only control there is.
 */
const CONNECT_TIMEOUT_MS = 60_000;

/**
 * Wallet provider.
 *
 * No `optInWallets` list on purpose. That option is a whitelist compared with
 * exact equality against the name each wallet registers, so "OKX" there hides a
 * wallet that registers as "OKX Wallet" (that is why OKX showed as not
 * installed while Panora, which passes no list, saw it). With no list the
 * adapter picks up every AIP-62 wallet in the page, and the panel below decides
 * the order.
 */
export function WalletContextProvider({ children }: { children: React.ReactNode }) {
  return (
    <AptosWalletAdapterProvider
      /**
       * `autoConnect` is what keeps a visitor signed in. The adapter stores the
       * wallet's name ("AptosWalletName" in localStorage) when it connects, and
       * with this off the next page load started from scratch and asked for a
       * fresh approval, which is the "it logs me out every time" report. With it
       * on, the wallet is reconnected silently on load, and the ONLY thing that
       * ends a session is the Log out button: `disconnect()` is what removes the
       * stored name (wallet-adapter-core), and nothing else does.
       */
      autoConnect={true}
      onError={(e) => console.error("Wallet error:", e)}
    >
      {children}
    </AptosWalletAdapterProvider>
  );
}

export function useAptos() {
  return { aptos, config };
}

/** Is an Aptos wallet provider injected into the page? */
function detectWallet(): boolean {
  if (typeof window === "undefined") return false;
  return hasInjectedWallet(window);
}

/**
 * A user-visible message for a failed connect.
 *
 * A rejection (the user clicked Reject) is a normal, expected outcome and must
 * read as one — not as a generic failure and never as a stuck button. The
 * adapter surfaces it as an error whose message mentions "rejected"/"denied",
 * so those two words are the only ones matched, deliberately: matching anything
 * else would rewrite real errors (a missing module, a network problem) into a
 * false "you rejected it".
 */
function connectErrorMessage(e: any): string {
  const raw = String(e?.message ?? e ?? "").trim();
  if (/reject|denied/i.test(raw)) {
    return "You rejected the request in Petra, so nothing was connected. You can try again.";
  }
  return raw || "Could not connect to Petra. Open the extension and try again.";
}

/**
 * Whether a wallet's reported network is the chain this build targets.
 *
 * Only positive evidence of another chain counts as a mismatch. A wallet that
 * has not reported its network yet is treated as usable rather than blocked,
 * because the user cannot fix a value that has not arrived. This is the single
 * predicate behind both the warning and the hard block.
 */
export function isExpectedNetwork(
  networkName: string | undefined,
  chainId: unknown
): boolean {
  const known = networkName !== undefined || chainId !== undefined;
  return !known || networkName === "testnet" || String(chainId) === "2";
}

/** The connected wallet's chain id, its name, and whether it is on the expected chain. */
export function useWalletNetwork() {
  const { network, account } = useWallet();
  const chainId = network?.chainId ?? (account as any)?.chainId;
  const name = network?.name;
  return {
    chainId,
    name,
    isTestnet: isExpectedNetwork(name, chainId),
  };
}

/**
 * The write guard: a hard block, not a warning.
 *
 * When the connected wallet is on another network this returns a plain sentence
 * explaining it, otherwise null. Buy, sell, claim and create all refuse while it
 * is non-null. The app targets `Network.TESTNET` only, so a write sent from
 * another chain would either be rejected by the wallet or land on the wrong
 * network. The sentence keeps the same in-Petra click path as the badge, so the
 * fix is one action away.
 */
export function useNetworkBlock(): string | null {
  const { connected, account } = useWallet();
  const { chainId, name, isTestnet } = useWalletNetwork();
  if (!connected || !account || isTestnet) return null;
  const label = name
    ? name.charAt(0).toUpperCase() + name.slice(1)
    : chainId
      ? `chain ${chainId}`
      : "another network";
  return `Petra is on ${label}. This app runs on ${NETWORK_NAME} only, so buys, sells, claims and creations are blocked. Switch Petra to Aptos ${NETWORK_LABEL} to continue. In Petra: Settings, Network, then Aptos ${NETWORK_LABEL}.`;
}

/**
 * A prominent, actionable warning when the connected wallet is not on
 * testnet. It is advisory: the actual refusal lives in {@link useNetworkBlock}
 * and in the write layer, so a trade is blocked even if the user ignores this.
 * Where the wallet adapter exposes `changeNetwork` the switch is one click;
 * where the wallet does not support it (the call rejects) the user is told to
 * switch in Petra.
 */
export function NetworkWarning() {
  const { connected, account, changeNetwork, wallet } = useWallet();
  const { chainId, name, isTestnet } = useWalletNetwork();
  const [busy, setBusy] = useState(false);
  const [manual, setManual] = useState(false);

  // A wallet that switched (or that the visitor switched by hand) must not keep
  // the old instruction on screen, so the fallback resets whenever the chain
  // changes under us.
  useEffect(() => {
    setManual(false);
  }, [chainId, isTestnet]);

  if (!connected || !account || isTestnet) return null;

  const walletName = wallet?.name ?? "Your wallet";
  const label = name
    ? name.charAt(0).toUpperCase() + name.slice(1)
    : chainId
      ? `chain ${chainId}`
      : "another network";

  const switchToTestnet = async () => {
    setBusy(true);
    try {
      await changeNetwork(IS_MAINNET ? Network.MAINNET : Network.TESTNET);
    } catch {
      setManual(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="net-warn flex w-full flex-col items-start gap-1.5 rounded-md border border-yellow-500/40 bg-yellow-500/10 px-2.5 py-2 text-left">
      <span className="text-[11px] leading-snug text-yellow-500">
        {walletName} is on {label}.
      </span>
      {manual ? (
        <span className="text-[11px] leading-snug text-yellow-500/80">
          Switch in {walletName}: Settings, Network.
        </span>
      ) : (
        <button
          onClick={switchToTestnet}
          disabled={busy}
          className="rounded-sm border border-yellow-500/50 px-2 py-0.5 text-[11px] text-yellow-500 transition-colors hover:bg-yellow-500/10 disabled:opacity-50"
        >
          {busy ? "Switching…" : "Switch to Testnet"}
        </button>
      )}
    </div>
  );
}

export function WalletButton({ collapsed = true }: { collapsed?: boolean }) {
  const { connected, account, connect, disconnect, wallets, wallet, notDetectedWallets } = useWallet();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [picker, setPicker] = useState(false);
  const { isTestnet, chainId: networkChainId } = useWalletNetwork();

  const timeoutRef = useRef<number | null>(null);
  const clearConnectTimeout = () => {
    if (timeoutRef.current !== null) {
      window.clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  };
  useEffect(() => clearConnectTimeout, []);

  useEffect(() => {
    if (!connected) return;
    setOpen(false);
    setPicker(false);
    setErr("");
  }, [connected]);

  /**
   * The adapter reports a connection by re-rendering, and `connect()` can also
   * resolve without connecting at all (see `pickWallet`), so the outcome is read
   * from this ref rather than from the promise.
   */
  const connectedRef = useRef(connected);
  useEffect(() => {
    connectedRef.current = connected;
  }, [connected]);

  /**
   * The adapter discovers injected wallets on its own schedule, so a click in
   * the first second of the page can arrive before that list exists. Waiting for
   * it is what lets the button read a plain "Connect" from the first paint
   * instead of guessing "Install Petra" and correcting itself a moment later —
   * that flip, plus the note that appeared under it, is what the visitor saw as
   * the button jumping when the page opened.
   */
  const walletsRef = useRef(wallets);
  useEffect(() => {
    walletsRef.current = wallets;
  }, [wallets]);
  const waitForWallets = async () => {
    let list = walletsRef.current ?? [];
    const deadline = Date.now() + 1500;
    while (list.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => window.setTimeout(resolve, 100));
      list = walletsRef.current ?? [];
    }
    return list;
  };

  /**
   * A wallet can be handed the request and never answer: a locked extension, a
   * provider that resolves without connecting, a phone with nothing injected.
   * Either way the user gets a sentence saying so, instead of a button that
   * returns to "Connect" as if nothing had been asked.
   */
  const confirmConnected = async () => {
    await new Promise((resolve) => window.setTimeout(resolve, 900));
    if (!connectedRef.current) setErr(noAnswerMessage());
  };

  /**
   * Connect to one wallet the visitor picked from the list.
   *
   * The timeout and the confirmation live here rather than in the list, so a
   * wallet that never answers still ends in a sentence instead of a button that
   * silently returns to Connect.
   */
  const doConnect = async (name: string) => {
    setErr("");
    setPicker(false);
    setBusy(true);
    let settled = false;
    clearConnectTimeout();
    timeoutRef.current = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      timeoutRef.current = null;
      setBusy(false);
      setErr(
        "No response from wallet. If no prompt appeared, unlock your wallet or open uptop.fun inside your wallet app, then try again."
      );
    }, CONNECT_TIMEOUT_MS);

    try {
      await connect(name as any);
      const chosen = (walletsRef.current ?? []).find((w) => w.name === name);
      if (!chosen || !canOpenWalletApp(chosen)) await confirmConnected();
    } catch (e: any) {
      if (!settled) setErr(connectErrorMessage(e));
    } finally {
      settled = true;
      clearConnectTimeout();
      setBusy(false);
    }
  };

  /**
   * A Connect tap discovers wallets and then shows them, instead of silently
   * picking one. Installed wallets get Connect, the rest get Install, which is
   * what a visitor with no wallet needs to see: a list of what this site
   * supports, not a sentence naming one of them.
   */
  const handleConnect = async () => {
    setErr("");
    if (
      typeof navigator !== "undefined" &&
      cannotConnectHere(navigator.userAgent, navigator.maxTouchPoints, window)
    ) {
      setErr(noWalletMessage(true));
      return;
    }
    setBusy(true);
    const list = await waitForWallets();
    setBusy(false);
    // The panel always opens: with nothing installed it is the list of wallets
    // this site supports, each with a link to get it, which is more useful than
    // a sentence naming two of them.
    setPicker(true);
  };

  /**
   * Honour a Connect press that happened before this component existed.
   *
   * While the wallet chunk loads, the button on screen is the sidebar's
   * placeholder, which can warm the chunk but cannot connect anything. The press
   * is left behind for this component (lib/wallet-layer.ts) and consumed once
   * here, and it survives the reload a failed chunk triggers, so on a slow phone
   * one tap ends in a connected wallet rather than in tapping the same button a
   * second time.
   */
  useEffect(() => {
    if (takeConnectRequest()) void handleConnect();
    // On mount only: reading the request consumes it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Connected: show the address with a disconnect menu.
  if (connected && account) {
    const addr = account.address.toString();
    const chainId = networkChainId ?? (account as any)?.chainId;
    const walletName = wallet?.name ?? "Aptos";

    return (
      <div className="flex flex-col items-end gap-2">
        <div className="relative">
          <button
            onClick={() => setOpen(!open)}
            className="btn-secondary flex items-center gap-2"
          >
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                isTestnet ? "bg-[var(--buy)]" : "bg-yellow-500"
              }`}
            />
            <span className="data-mono text-sm">
              {addr.slice(0, 6)}…{addr.slice(-4)}
            </span>
            {!collapsed && (
              <span className="text-[10px] text-[var(--text-dim)] ml-1">
                {walletName}
              </span>
            )}
          </button>
          {open && (
            <div className="absolute right-0 mt-2 w-56 bg-[var(--card)] border border-[var(--border)] rounded-lg shadow-lg z-50">
              <div className="px-4 py-2 border-b border-[var(--border)]">
                <div className="text-[10px] text-[var(--text)]/50 uppercase tracking-wide">
                  {walletName}
                </div>
                <div className="data-mono text-xs text-[var(--text-muted)]">
                  {addr.slice(0, 10)}…{addr.slice(-8)}
                </div>
                <div className="text-[10px] text-[var(--text-dim)] mt-1">
                  {isTestnet ? `Aptos ${NETWORK_LABEL}` : `Chain ID ${chainId ?? "?"}`}
                </div>
              </div>
              <a
                href={`https://explorer.aptoslabs.com/account/${addr}?network=${EXPLORER_NETWORK}`}
                target="_blank"
                rel="noopener noreferrer"
                className="block w-full text-left px-4 py-2 text-sm hover:bg-[var(--card-hover)]"
              >
                View in explorer ↗
              </a>
              <button
                onClick={() => {
                  disconnect();
                  setOpen(false);
                }}
                className="w-full text-left px-4 py-2 text-sm hover:bg-[var(--card-hover)]"
              >
                Log out
              </button>
            </div>
          )}
        </div>
        {!collapsed && <NetworkWarning />}
      </div>
    );
  }

  // One row per wallet this site supports, in the order we want them shown:
  // Petra first (the one we recommend), then OKX, Bitget, Backpack. Wallets the
  // adapter found but that are not on that list are appended, so a visitor with
  // Pontem or Nightly can still connect instead of being told to install one of
  // our four.
  const installedWallets = (wallets ?? []).filter(
    (w) => w.readyState === "Installed" && !/^continue with/i.test(w.name)
  );
  const flat = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, "");
  const findInstalled = (linkName: string) =>
    installedWallets.find((w) => {
      const a = flat(w.name);
      const b = flat(linkName);
      return a === b || a.startsWith(b) || b.startsWith(a);
    });
  const walletRows: {
    key: string;
    name: string;
    icon: string;
    installed: boolean;
    walletName?: string;
    url?: string;
    recommended?: boolean;
  }[] = WALLET_LINKS.map((link) => {
    const hit = findInstalled(link.name);
    return {
      key: link.name,
      name: link.name,
      icon: hit?.icon || link.icon,
      installed: Boolean(hit),
      walletName: hit?.name,
      url: link.url,
      recommended: link.name === "Petra",
    };
  });
  for (const w of installedWallets) {
    if (walletRows.some((r) => r.installed && r.walletName === w.name)) continue;
    walletRows.push({
      key: w.name,
      name: w.name,
      icon: w.icon ?? "",
      installed: true,
      walletName: w.name,
    });
  }

  return (
    <div className="wallet-connect-wrap">
      {/* One row: the Aptos mark, the chain name and the Connect pill at the end.
          Header.tsx paints this same row before this chunk arrives, so the two
          renders are interchangeable and nothing moves or changes label when the
          wallet stack finishes loading. */}
      <div className="wallet-connect-row">
        {!collapsed && (
          <span className="wallet-mark wallet-label" aria-hidden="true">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/aptos-coin.svg" alt="" />
          </span>
        )}
        {!collapsed && <span className="wallet-mark-label wallet-label">Aptos</span>}
        <button
          onClick={handleConnect}
          disabled={busy}
          className="btn-primary wallet-connect"
        >
          {busy ? "Connecting…" : "Connect"}
        </button>
      </div>

      {picker && typeof document !== "undefined" && createPortal(
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 px-4"
          onClick={() => setPicker(false)}
        >
          <div
            className="w-full max-w-[380px] rounded-2xl border border-[var(--border)] bg-[#161616] p-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center justify-between">
              <span className="text-sm font-semibold text-[var(--text)]">
                Connect a wallet
              </span>
              <button
                onClick={() => setPicker(false)}
                className="text-[var(--text-dim)] hover:text-[var(--text)]"
                aria-label="Close"
              >
                ✕
              </button>
            </div>

            <div className="flex flex-col gap-2">
              {walletRows.map((row) => (
                <div
                  key={row.key}
                  className="flex items-center gap-3 rounded-xl bg-[#1d1d1d] px-3 py-3"
                >
                  {row.icon ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={row.icon}
                      alt=""
                      width={36}
                      height={36}
                      className="h-9 w-9 shrink-0 rounded-lg"
                    />
                  ) : (
                    <span className="h-9 w-9 shrink-0 rounded-lg bg-[var(--border)]" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-semibold text-[var(--text)]">
                        {row.name}
                      </span>
                      {row.recommended && (
                        <span className="shrink-0 rounded-full bg-[var(--buy)]/15 px-2 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-[var(--buy)]">
                          Recommended
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-[var(--text-dim)]">
                      {row.installed ? "Detected" : "Not installed"}
                    </div>
                  </div>
                  {row.installed ? (
                    <button
                      onClick={() => doConnect(row.walletName!)}
                      className="shrink-0 rounded-full bg-[var(--buy)]/25 px-4 py-1.5 text-xs font-semibold text-[var(--buy)] hover:bg-[var(--buy)]/35"
                    >
                      Connect
                    </button>
                  ) : (
                    <a
                      href={row.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="shrink-0 rounded-full bg-[var(--text)]/10 px-4 py-1.5 text-xs font-semibold text-[var(--text-muted)] hover:bg-[var(--text)]/15"
                    >
                      Install
                    </a>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>,
        document.body
      )}

      {err && (
        <span className="wallet-connect-err text-[11px] text-red-400 max-w-[220px] text-right">
          {err}
        </span>
      )}
    </div>
  );
}

/**
 * Log out.
 *
 * A visible control, not a menu item: the sidebar showed the account panel but
 * nowhere to end the session, and the connection now survives a reload, so
 * without this there would be no way out at all. `disconnect()` is also what
 * clears the stored wallet name that autoConnect reads, so this button is the
 * only thing that permanently ends a session.
 */
export function WalletLogout() {
  const { disconnect } = useWallet();
  return (
    <button
      type="button"
      onClick={() => disconnect()}
      className="wallet-logout"
    >
      Log out
    </button>
  );
}
