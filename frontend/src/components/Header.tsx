"use client";

import { useEffect, useRef, useState, type MouseEvent } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import dynamic from "next/dynamic";
import { repairChunkFromError, reloadFresh, requestConnect } from "@/lib/wallet-layer";
import { cannotConnectHere, noWalletMessage } from "@/lib/wallet-choice";
import { BRIDGE_URL, IS_MAINNET, NETWORK_LABEL } from "@/lib/config";

/* The wallet half of the sidebar is fetched separately on purpose: importing it
   here would put the Aptos SDK and its multi megabyte WebAssembly blob into the
   first load of every page. It costs one small request once the page is up. */
const HeaderWallet = dynamic(() => import("./HeaderWallet"), {
  ssr: false,
  loading: () => <WalletPlaceholder />,
});

/* The phone's testnet strip, loaded the same late way and for the same reason.
   It sits outside the sidebar on purpose: inside the wallet slot it was capped
   by that slot's width rules and collapsed into a column of single words. */
const NetworkStrip = dynamic(() => import("./NetworkStrip"), { ssr: false });

/**
 * What the sidebar shows while the wallet chunk is on its way, which on a slow
 * link is several seconds because that chunk carries the Aptos SDK and its
 * WebAssembly payload.
 *
 * It paints the same two rows the loaded component paints, the network readout
 * and the connect row, including the Aptos mark. Painting them here is the point
 * rather than a detail: this render is in the HTML, so the row is on screen from
 * the first frame, and because the loaded component renders the identical markup
 * the swap is invisible. A lone button here is what made the bottom of the
 * sidebar grow and change its label a moment after the page opened.
 *
 * `collapsed` cannot reach this component (a `dynamic()` fallback takes no
 * props), so the labels are hidden by the `.wallet-label` rule in globals.css
 * instead, which is also why the loaded copy carries the same class.
 */
function WalletPlaceholder() {
  const [state, setState] = useState<"idle" | "loading" | "failed" | "nowallet">(
    "idle"
  );
  const [exhausted, setExhausted] = useState(false);
  const lastError = useRef<unknown>(null);

  /**
   * Ask for the wallet chunk.
   *
   * The outcome comes from the import itself, never from a countdown. The
   * earlier version flipped this to "Tap to retry" after eight seconds, which
   * called a megabyte of SDK over a phone network a failure while it was still
   * downloading, and read as a wallet that would not connect.
   */
  const ask = () => {
    /**
     * A phone's own browser cannot have a wallet extension in it, so with
     * nothing injected this tap cannot end in a connection and the chunk the
     * button would fetch is a megabyte: several seconds of "Connecting…" that
     * finish with the sentence that could have been shown at once. The press is
     * still handed to the layer (so the loaded component repeats the same
     * answer and nothing flickers when it swaps in), but the answer is here now.
     */
    if (
      typeof navigator !== "undefined" &&
      cannotConnectHere(navigator.userAgent, navigator.maxTouchPoints, window)
    ) {
      requestConnect();
      setState("nowallet");
      return;
    }
    if (state === "failed") {
      // A tap here has to REPAIR the load, not repeat it: the browser stored the
      // failure, so the same request fails again until that entry is replaced.
      repairChunkFromError(lastError.current);
      if (!reloadFresh()) setExhausted(true);
      return;
    }
    setState("loading");
    // The layer cannot be asked to connect yet, so the press is left for it: the
    // real button picks it up the moment it exists. One tap, even when the chunk
    // takes a while on a phone or the tab has to reload to repair it.
    requestConnect();
    import("./HeaderWallet").then(
      () => setState("idle"),
      (e) => {
        lastError.current = e;
        setState("failed");
        // The shell repairs and reloads a failed chunk on its own
        // (lib/wallet-late.tsx), and it can only see this if the rejection is
        // left unhandled.
        throw e;
      }
    );
  };

  return (
    <>
      <div className="flex items-center justify-between px-2 py-1.5">
        <span className="wallet-label text-[10px] uppercase tracking-wider text-[var(--text-dim)]">
          Network
        </span>
        <span className="flex items-center gap-1.5 text-xs font-medium text-[var(--buy)]">
          <span className="h-1.5 w-1.5 rounded-full bg-[var(--buy)]" />
          <span className="wallet-label">{NETWORK_LABEL}</span>
        </span>
      </div>

      <div className="wallet-connect-row">
        <span className="wallet-mark wallet-label" aria-hidden="true">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/aptos-coin.svg" alt="" />
        </span>
        <span className="wallet-mark-label wallet-label">Aptos</span>
        <button type="button" onClick={ask} className="btn-primary wallet-connect">
          {state === "loading"
            ? "Connecting…"
            : state === "failed"
              ? "Tap to retry"
              : "Connect"}
        </button>
      </div>

      {exhausted && (
        <span className="wallet-connect-err text-[11px] text-red-400 max-w-[220px] text-right">
          The wallet did not load. Reload the page, or try again later.
        </span>
      )}

      {state === "nowallet" && (
        <span className="wallet-connect-err text-[11px] text-red-400 max-w-[220px] text-right">
          {noWalletMessage(true)}
        </span>
      )}
    </>
  );
}

const NAV = [
  { href: "/", label: "Home", icon: "◈" },
  { href: "/tokens", label: "Explore", icon: "⌕" },
  { href: "/create", label: "Launch", icon: "▲" },
  { href: "/stats", label: "Stats", icon: "▤" },
  { href: "/dashboard", label: "Dashboard", icon: "◉" },
];

const SIDEBAR_OPEN = "12rem";
const SIDEBAR_COLLAPSED = "4rem";

export default function Header() {
  const pathname = usePathname();
  const [collapsed, setCollapsed] = useState(false);
  /** The locked Bridge row's explanation, opened by pressing it. */
  const [bridgeNote, setBridgeNote] = useState(false);

  /**
   * Home, pressed while already on the home page, has nowhere to navigate to,
   * so the click used to do nothing at all. It now returns the visitor to the
   * top of the page, which is what the entry promises; from any other page the
   * link navigates home as usual.
   */
  const onNavClick =
    (href: string) => (event: MouseEvent<HTMLAnchorElement>) => {
      if (href !== "/" || pathname !== "/") return;
      event.preventDefault();
      const reduce = window.matchMedia(
        "(prefers-reduced-motion: reduce)",
      ).matches;
      window.scrollTo({ top: 0, behavior: reduce ? "auto" : "smooth" });
    };

  const toggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    document.documentElement.style.setProperty(
      "--sidebar-w",
      next ? SIDEBAR_COLLAPSED : SIDEBAR_OPEN,
    );
  };

  return (
    <>
      <aside
        className="app-sidebar sticky top-0 z-40 flex h-screen shrink-0 flex-col border-r border-[var(--border)] bg-[var(--bg-elevated)] transition-[width] duration-200"
        data-collapsed={collapsed ? "true" : "false"}
        style={{ width: "var(--sidebar-w, 16rem)" }}
      >
        {/* Logo + collapse toggle */}
        <div className="sidebar-brand flex items-center gap-3 border-b border-[var(--border)] p-4">
          <Link href="/" className="group flex min-w-0 flex-1 items-center gap-3">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src="/uptop-logo.png"
              alt=""
              className="h-9 w-9 shrink-0 transition-transform group-hover:scale-105"
            />
            {!collapsed && (
              <span className="truncate font-display text-lg font-bold tracking-tight text-[var(--text)]">
                Uptop
              </span>
            )}
          </Link>
          <button
            onClick={toggleCollapsed}
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            className="sidebar-toggle flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] transition-all hover:bg-[var(--card-hover)] hover:text-[var(--text)]"
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d={collapsed ? "M9 18l6-6-6-6" : "M15 18l-6-6 6-6"}
              />
            </svg>
          </button>
        </div>

        {/* Navigation */}
        <nav className="flex-1 space-y-1 overflow-y-auto p-3">
          {NAV.map((item) => {
            const active =
              item.href === "/"
                ? pathname === "/" || pathname === "/token"
                : pathname.startsWith(item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                title={collapsed ? item.label : undefined}
                onClick={onNavClick(item.href)}
                className={`nav-item flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm transition-all ${
                  collapsed ? "justify-center" : ""
                } ${active ? "active font-medium" : ""}`}
              >
                <span className="shrink-0 text-base opacity-70">{item.icon}</span>
                {!collapsed && <span className="nav-label">{item.label}</span>}
              </Link>
            );
          })}
        </nav>

        {/* Bottom: the way in from another chain, then the network and the
            wallet. HeaderWallet carries the wallet half and is loaded after the
            page is up, so the shell stays light. */}
        <div className="sidebar-wallet space-y-2 border-t border-[var(--border)] p-3">
          {/* Bridge sits down here rather than in the list above because it is
              not a page of this site. On mainnet it opens the bridge in a new
              tab; on testnet there is nothing on the other side to bridge to, so
              it is a locked row that says why instead of a link that dead-ends.
              Pressing it is how a visitor learns which network this is. */}
          {IS_MAINNET ? (
            <a
              href={BRIDGE_URL}
              target="_blank"
              rel="noopener noreferrer"
              title={collapsed ? "Bridge" : undefined}
              className={`nav-item flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm transition-all ${
                collapsed ? "justify-center" : ""
              }`}
            >
              <span className="shrink-0 text-base opacity-70">⇄</span>
              {!collapsed && <span className="nav-label">Bridge</span>}
              {!collapsed && (
                <span className="nav-ext shrink-0 text-[10px] opacity-50" aria-hidden="true">
                  ↗
                </span>
              )}
            </a>
          ) : (
            <>
              <button
                type="button"
                onClick={() => setBridgeNote((open) => !open)}
                aria-expanded={bridgeNote}
                title={collapsed ? "Bridge, mainnet only" : undefined}
                className={`nav-item flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm text-[var(--text-dim)] transition-all ${
                  collapsed ? "justify-center" : ""
                }`}
              >
                <span className="shrink-0 text-base opacity-70">⇄</span>
                {!collapsed && <span className="nav-label">Bridge</span>}
              </button>
              {bridgeNote && !collapsed && (
                <p className="px-3 text-[11px] text-[var(--text-dim)]">Mainnet only.</p>
              )}
            </>
          )}
          <HeaderWallet collapsed={collapsed} />
        </div>
      </aside>

      {/* Outside the sidebar: see NetworkStrip. */}
      <NetworkStrip />
    </>
  );
}
