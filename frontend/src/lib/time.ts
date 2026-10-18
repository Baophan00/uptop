/**
 * A fixed-format UTC stamp for anything we print next to real dates.
 *
 * The viewer's own locale and UTC offset must never touch it: the same trade has
 * to read the same in every browser, and everything this app says about time is
 * UTC (the chart's buckets, its axis, and this). Format is DD/MM/YYYY HH:MM UTC,
 * so it reads in the same order as the chart's axis labels.
 */
export function formatUtcStamp(secs: number): string {
  if (!secs) return "unknown";
  const d = new Date(secs * 1000);
  if (!Number.isFinite(d.getTime())) return "unknown";
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ` +
    `${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`
  );
}

/**
 * The indexer returns "2026-10-10T09:47:15" with no timezone. `new Date()` reads
 * that as local time, which silently shifted every trade's age by the viewer's
 * UTC offset — the reason a trade placed seconds ago showed as hours old.
 */
export function parseIndexerTime(value: string): number {
  if (!value) return 0;
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(value);
  const ms = new Date(hasZone ? value : `${value}Z`).getTime();
  return Number.isFinite(ms) ? ms / 1000 : 0;
}
