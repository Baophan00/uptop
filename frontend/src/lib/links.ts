/**
 * Allowlist for the social links a coin carries.
 *
 * The values are written by whoever created the coin and then rendered on the
 * coin page. A `javascript:` or `data:` value there would run in the visitor's
 * browser the moment that link was clicked, so a link is only ever turned into
 * an href when it survives this check. Values without a scheme (`x.com/uptop`)
 * are the shape the create form has always accepted, so they are normalised to
 * https rather than rejected — that keeps working links working.
 */

/** RFC 3986 scheme prefix, e.g. `https:`, `javascript:`, `data:`. */
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

/**
 * `raw` as a safe absolute http(s) URL, or null when it must not be linked.
 *
 * Accepts `https://…`, `http://…`, and bare values like `x.com/uptop` or
 * `//t.me/uptop` (normalised to https). Rejects every other scheme, including
 * `javascript:`, `data:`, `vbscript:`, `file:` and `mailto:`, and rejects a
 * host with no dot — which is how a value like `https://javascript:alert(1)`
 * would otherwise slip through as an http URL.
 */
export function safeHttpUrl(raw: string | undefined | null): string | null {
  const value = (raw ?? "").trim();
  if (!value) return null;

  const candidate = SCHEME_RE.test(value)
    ? value
    : `https://${value.replace(/^\/+/, "")}`;

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!url.hostname.includes(".")) return null;
  return url.toString();
}

/** True when `raw` may be rendered as a link. */
export function isSafeHttpUrl(raw: string | undefined | null): boolean {
  return safeHttpUrl(raw) !== null;
}
