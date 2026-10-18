/**
 * Which wallet a Connect tap should try, and what to say when none can be used.
 *
 * Kept out of `lib/aptos.tsx` (pure functions, no SDK import) so `npm test`
 * covers it, because the failure it guards against is invisible: the adapter
 * lists opt-in entries named "Petra" and "OKX" that are only PLACEHOLDERS with
 * `readyState: "NotDetected"`, and wallet-adapter-core's `connect(walletName)`
 * returns quietly for a wallet it cannot use — it does not connect, it does not
 * throw. A tap that hands the core one of those placeholders therefore resolves
 * with nothing happening at all, which reads as a Connect button that is stuck.
 */

/** A wallet as the Aptos adapter exposes it in `useWallet().wallets`. */
export type AdapterWallet = {
  name: string;
  /** "Installed" only for a wallet that is actually injected and usable. */
  readyState?: string;
  /** Present on an AIP-62 wallet that can open its own app from a phone. */
  openInMobileApp?: unknown;
  deeplinkProvider?: unknown;
};

/** Preference order when more than one wallet is installed. */
const PREFERRED = [
  "Petra",
  "OKX",
  "Bitget Wallet",
  "Backpack Wallet",
  "Backpack",
  "Pontem",
  "Nightly",
  "Martian",
];

/** Can this wallet be reached from a phone by opening its own app? */
export function canOpenWalletApp(wallet: AdapterWallet): boolean {
  return Boolean(wallet.openInMobileApp || wallet.deeplinkProvider);
}

/**
 * The wallet a tap should try, or null when this browser cannot connect at all.
 *
 * Only an `Installed` wallet is a real candidate. The placeholder entries are
 * deliberately skipped: they are the reason a tap used to do nothing.
 */
export function pickWallet(
  list: readonly AdapterWallet[] | undefined,
  onPhone: boolean
): AdapterWallet | null {
  const all = list ?? [];
  const installed = all.filter((w) => w.readyState === "Installed");
  const ranked = [
    ...PREFERRED.flatMap((name) => installed.filter((w) => w.name === name)),
    ...installed.filter((w) => !PREFERRED.includes(w.name)),
  ];
  if (ranked.length) return ranked[0];

  // Nothing injected. On a phone a wallet can still be reached by opening its
  // own app, and that hand-over is a path the adapter performs itself.
  if (!onPhone) return null;
  return all.find(canOpenWalletApp) ?? null;
}

/**
 * Is this a phone (or a tablet reporting a desktop user agent)?
 *
 * iPadOS 13 and later send a "Macintosh" user agent, so a touch count is the
 * only thing that gives the device away; without it an iPad would be told to
 * install a browser extension it cannot have.
 */
export function isPhoneBrowser(
  userAgent: string | undefined,
  maxTouchPoints = 0
): boolean {
  const ua = userAgent ?? "";
  if (/iPhone|iPod|iPad|Android/i.test(ua)) return true;
  return /Macintosh/.test(ua) && maxTouchPoints > 1;
}

/** What to tell someone whose browser has no wallet in it. */
export function noWalletMessage(onPhone: boolean): string {
  return onPhone
    ? "This browser has no wallet. Open uptop.fun inside a wallet app, or use Petra, OKX, Backpack or Bitget Wallet on a computer."
    : "No wallet detected. Install Petra, OKX, Backpack or Bitget Wallet, then reload.";
}

/**
 * Is a wallet injected into this page right now?
 *
 * The globals below are the ones an Aptos wallet writes at document start, and
 * the check has to be cheap and synchronous: it decides whether a tap is worth
 * waiting for at all. It is deliberately narrow — a false positive only costs
 * the visitor a short wait, while a false negative would tell someone with a
 * wallet in the page that there is none.
 */
export function hasInjectedWallet(win: unknown): boolean {
  const g = (win ?? {}) as Record<string, unknown>;
  return Boolean(
    g.aptos ||
      g.petra ||
      g.okxwallet ||
      g.bitkeep ||
      g.backpack ||
      g.pontem ||
      g.nightly ||
      g.martian
  );
}

/**
 * True when a tap cannot end in a connection, so the answer is known before
 * anything is loaded.
 *
 * A phone's own browser cannot install a wallet extension, so with nothing
 * injected there is nothing to wait for: not the adapter's list, and above all
 * not the wallet chunk, which is a megabyte and on a slow phone is several
 * seconds of "Connecting…" that ends in the very message that could have been
 * shown at once. Reported 2026-10-13 from Chrome on Android as a Connect button
 * stuck on "Connecting…" that then went quiet with no message.
 */
export function cannotConnectHere(
  userAgent: string | undefined,
  maxTouchPoints = 0,
  win: unknown = undefined
): boolean {
  return isPhoneBrowser(userAgent, maxTouchPoints) && !hasInjectedWallet(win);
}

/** What to tell someone whose wallet was asked and never answered. */
export function noAnswerMessage(): string {
  return "The wallet did not complete the connection. Open Petra, approve uptop.fun, then tap Connect again.";
}

/**
 * The wallets this site supports, with where to get each one.
 *
 * Kept here rather than read from the adapter because the adapter only knows
 * about wallets that announced themselves in this browser: with none installed
 * its "not detected" list is empty, and the connect panel would then show
 * nothing at all instead of the four wallets a visitor can choose from.
 */
export const WALLET_LINKS: { name: string; url: string; icon: string }[] = [
  { name: "Petra", url: "https://petra.app/", icon: "/wallets/petra.png" },
  { name: "OKX Wallet", url: "https://www.okx.com/web3", icon: "/wallets/okx.png" },
  { name: "Bitget Wallet", url: "https://web3.bitget.com/", icon: "/wallets/bitget.png" },
  { name: "Backpack", url: "https://backpack.app/", icon: "/wallets/backpack.png" },
];
