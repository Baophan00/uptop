import { safeHttpUrl } from "@/lib/links";

/** One link type's own mark, drawn inline so it needs no request and inherits
    the current text colour. */
export type SocialKind = "website" | "x" | "telegram";

export function SocialIcon({ kind, className = "h-4 w-4" }: { kind: SocialKind; className?: string }) {
  if (kind === "x") {
    return (
      <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden>
        <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
      </svg>
    );
  }
  if (kind === "telegram") {
    return (
      <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden>
        <path d="M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3c2.6 2.8 2.6 15.2 0 18M12 3c-2.6 2.8-2.6 15.2 0 18" />
    </svg>
  );
}

/** A coin's link as a button: the mark for that place, in a fixed slot so every
    coin's row reads the same. Anything that is not an http(s) URL is shown as a
    dimmed mark with no href, since the value was written by whoever launched. */
export function SocialLink({ href, kind, label }: { href: string; kind: SocialKind; label: string }) {
  const safe = safeHttpUrl(href);
  const base = "flex h-8 w-8 items-center justify-center rounded border border-[var(--border)] transition-colors";
  if (!safe) {
    return (
      <span title={label} aria-label={label} className={`${base} text-[var(--text)]/35`}>
        <SocialIcon kind={kind} />
      </span>
    );
  }
  return (
    <a href={safe} target="_blank" rel="noopener noreferrer" title={label} aria-label={label}
      className={`${base} text-[var(--text-muted)] hover:text-[var(--text)] hover:border-[var(--primary)]`}>
      <SocialIcon kind={kind} />
    </a>
  );
}

/** The same three marks, quiet and not clickable, for rows that are already a
    link themselves: a card cannot hold a second anchor inside the first. */
export function SocialMarks({ website, twitter, telegram, className = "h-3.5 w-3.5" }: {
  website?: string; twitter?: string; telegram?: string; className?: string;
}) {
  if (!website && !twitter && !telegram) return null;
  return (
    <span className="flex items-center gap-1.5">
      {website && <span title="Website" className="text-[var(--text-muted)]"><SocialIcon kind="website" className={className} /></span>}
      {twitter && <span title="X" className="text-[var(--text-muted)]"><SocialIcon kind="x" className={className} /></span>}
      {telegram && <span title="Telegram" className="text-[var(--text-muted)]"><SocialIcon kind="telegram" className={className} /></span>}
    </span>
  );
}
