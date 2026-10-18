"use client";

/**
 * Minimal footer. The Platform / Community / Resources link columns used to
 * live here; they are now the entry screen on the home page, which is where
 * they were actually useful. A footer repeating the nav is just noise.
 */
export default function Footer() {
  return (
    <footer className="border-t border-[var(--border)] mt-24">
      <div className="max-w-6xl mx-auto px-6 py-8 flex flex-col sm:flex-row items-center justify-between gap-4">
        <div className="flex items-center gap-2.5">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/uptop-logo.png" alt="" className="h-6 w-6 shrink-0" />
          <span className="font-display text-sm font-bold tracking-tight text-[var(--text)]">
            Uptop
          </span>
          {/* Display only: the X account is not official yet, so this is not a link. */}
          <span className="font-mono text-[11px] tracking-wider text-[var(--text-dim)]">
            @Uptopdotfun
          </span>
          {/* The terms live one click from every page, because the risk of a coin
              with no intrinsic value belongs where a visitor already is. */}
          <a
            href="/terms"
            className="font-mono text-[11px] tracking-wider text-[var(--text-dim)] underline underline-offset-2 hover:text-[var(--text)]"
          >
            Terms and risk
          </a>
        </div>

        <div className="flex items-center gap-6 font-mono text-[11px] uppercase tracking-wider text-[var(--text-dim)]">
          <span>4.9B+ txs</span>
          <span>&lt;1s finality</span>
          <span>Creator-set trade fees</span>
        </div>

        <p className="text-xs text-[var(--text-dim)]">
          Built on Aptos
        </p>
      </div>
    </footer>
  );
}
