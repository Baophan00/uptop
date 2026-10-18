/**
 * Repairing the wallet layer when its chunk does not arrive.
 *
 * Plain functions with no JSX and no SDK import, so `npm test` covers them. This
 * is the half of the wallet that has to work on a phone: the layer is a lazy
 * chunk of over a megabyte, and when it does not land the sidebar is left with a
 * button that cannot connect.
 *
 * Two things are stored per tab in sessionStorage, and both outlive a reload on
 * purpose: how many repair reloads this tab has already spent, and whether the
 * visitor pressed Connect before the layer existed.
 */

/** Browsers word a failed chunk request in these ways. */
export const CHUNK_FAILURE =
  /Loading chunk|ChunkLoadError|Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i;

/** Where the reload attempts are counted, and how many are allowed. */
const RELOAD_KEY = "uptop_chunk_reload";
const MAX_RELOADS = 3;
const WINDOW_MS = 120_000;
/** Give the upload time to finish before trying again, longer each time. */
export const RELOAD_DELAY_MS = [2_000, 8_000, 20_000];

/** Where a Connect press is remembered while the layer is still loading. */
const CONNECT_KEY = "uptop_connect_requested";

/** The message a failed load carries, from either shape of error event. */
export function failureText(event: unknown): string {
  const e = event as {
    message?: string;
    reason?: { message?: string } | string;
    target?: { src?: string };
  };
  const reason = typeof e?.reason === "string" ? e.reason : e?.reason?.message;
  return String(e?.message ?? reason ?? e?.target?.src ?? "");
}

/** The URL of the file that failed, read out of that message. */
export function failedChunkUrl(
  event: unknown,
  origin: string
): string | null {
  const text = failureText(event);
  if (!text) return null;
  const found =
    text.match(/https?:\/\/[^\s)"']+\.js/) ??
    text.match(/\/_next\/static\/[^\s)"']+\.js/);
  if (!found) return null;
  return found[0].startsWith("http") ? found[0] : `${origin}${found[0]}`;
}

/**
 * Overwrite the stored failure for the chunk that failed.
 *
 * Measured 2026-10-12: when a chunk 404s mid-deploy the browser does not just
 * miss it once, it keeps the failure, so the same device stays broken after the
 * file is up and no plain reload fixes it. A request with `cache: "reload"` is
 * mandated to go to the network and overwrite the stored entry, so the file is
 * repaired in place before the page is fetched again. Nothing else can clear a
 * poisoned subresource entry from JavaScript.
 *
 * Returns the URL it repaired, or null when the error carried none.
 */
export function repairChunkFromError(event: unknown): string | null {
  const url = failedChunkUrl(event, location.origin);
  if (!url) return null;
  fetch(url, { cache: "reload" }).catch(() => {
    // Offline, or the file really is gone: the reload that follows still runs.
  });
  return url;
}

/** How many repair reloads this tab has spent inside the window. */
export function reloadAttempts(): number {
  try {
    const saved = JSON.parse(sessionStorage.getItem(RELOAD_KEY) || "null");
    if (saved && Date.now() - saved.at < WINDOW_MS) return saved.n;
  } catch {
    return 0;
  }
  return 0;
}

/**
 * Refetch the page under a URL the cache has never seen, so its HTML and the
 * chunk names inside it are current rather than whatever the cache is holding.
 *
 * Returns false when this tab has already tried too often, which is the honest
 * answer for a file that is really gone: a fourth reload would only loop, and
 * the caller has to say something to the visitor instead.
 */
export function reloadFresh(delayMs = 0): boolean {
  const attempt = reloadAttempts();
  if (attempt >= MAX_RELOADS) return false;
  try {
    sessionStorage.setItem(
      RELOAD_KEY,
      JSON.stringify({ at: Date.now(), n: attempt + 1 })
    );
  } catch {
    // No storage: reload anyway, the delay still spreads the attempts out.
  }
  const url = new URL(location.href);
  url.searchParams.set("r", String(Date.now()));
  window.setTimeout(() => location.replace(url.toString()), delayMs);
  return true;
}

/**
 * Remember that the visitor pressed Connect while the layer was still loading.
 *
 * The sidebar's placeholder cannot connect anything itself, and on a slow phone
 * the layer can take long enough that the visitor presses it and sees only
 * "Connecting…". The press is kept (sessionStorage, so it also survives the
 * reload a failed chunk triggers) and the real button honours it as soon as it
 * exists, which is the difference between one tap and tapping the same button
 * twice.
 */
export function requestConnect(): void {
  try {
    sessionStorage.setItem(CONNECT_KEY, "1");
  } catch {
    // No storage: the visitor simply taps again once the button is real.
  }
}

/** Consume that press. True at most once per request. */
export function takeConnectRequest(): boolean {
  try {
    const wanted = sessionStorage.getItem(CONNECT_KEY) === "1";
    if (wanted) sessionStorage.removeItem(CONNECT_KEY);
    return wanted;
  } catch {
    return false;
  }
}
