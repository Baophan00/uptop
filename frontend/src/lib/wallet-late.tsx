"use client";

import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import {
  CHUNK_FAILURE,
  RELOAD_DELAY_MS,
  failureText,
  reloadAttempts,
  reloadFresh,
  repairChunkFromError,
} from "./wallet-layer";

/**
 * Wallet stack, mounted late.
 *
 * The wallet adapter and the Aptos SDK it drags in come to roughly five
 * megabytes of JavaScript, none of which matters to someone who has not
 * connected a wallet yet. Importing the provider here instead of at the top of
 * the layout keeps that weight out of the first load of every page; the children
 * render immediately, and the provider takes over once its chunk arrives.
 *
 * Until then the wallet context reports connected:false, which is the truthful
 * answer for a visitor who has not connected, so nothing has to guard for a
 * missing provider.
 */

/**
 * A tab left open across a deploy asks for chunks the new build no longer has
 * and gets 404s. The router then dies and the built-in error boundary renders
 * "This page couldn't load", which reads as a broken site rather than a stale
 * one. Reloading fetches the current HTML and its current chunks, so the tab
 * heals itself.
 *
 * One reload is not enough, which is the part that was wrong before. A deploy is
 * not instantaneous: the HTML goes live while the largest chunk (the wallet
 * stack, over a megabyte) is still uploading, so a visitor arriving in that
 * window gets the same 404 again for as long as the upload takes — and a strict
 * one-reload-per-tab rule then gives up and shows the error for good. The
 * attempts are therefore counted over a short window, with a growing delay, and
 * only a failure that outlives all of them is treated as real.
 */
function useReloadOnChunkFailure() {
  useEffect(() => {
    const onFailure = (event: unknown) => {
      const text = failureText(event);
      if (!text) return;
      // A missing script file reports itself as an error event on the element
      // with no message, just a URL.
      const isChunkUrl = /_next\/static\/[^"']*\.js/.test(text);
      if (!isChunkUrl && !CHUNK_FAILURE.test(text)) return;

      repairChunkFromError(event);

      const attempt = reloadAttempts();
      reloadFresh(RELOAD_DELAY_MS[Math.min(attempt, RELOAD_DELAY_MS.length - 1)]);
    };

    // Chunk load failures surface as an error event on the window, and a failed
    // dynamic import can also land as an unhandled rejection.
    window.addEventListener("error", onFailure, true);
    window.addEventListener("unhandledrejection", onFailure);
    return () => {
      window.removeEventListener("error", onFailure, true);
      window.removeEventListener("unhandledrejection", onFailure);
    };
  }, []);
}

export default function WalletLate({ children }: { children: ReactNode }) {
  const [Provider, setProvider] = useState<ComponentType<{
    children: ReactNode;
  }> | null>(null);

  useReloadOnChunkFailure();

  useEffect(() => {
    let alive = true;
    import("./aptos")
      .then((m) => {
        if (alive) setProvider(() => m.WalletContextProvider);
      })
      .catch((e) => {
        // Never silent: this is the failure that leaves a sidebar with no
        // wallet in it, and the reload hook above needs a breadcrumb too. Left
        // unhandled on purpose so the hook sees this rejection.
        console.error("wallet chunk failed to load:", e);
        throw e;
      });
    return () => {
      alive = false;
    };
  }, []);

  if (!Provider) return <>{children}</>;
  return <Provider>{children}</Provider>;
}
