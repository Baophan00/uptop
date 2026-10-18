export function CoinIcon({
  iconUri,
  symbol,
  size = 40,
}: {
  iconUri: string;
  symbol: string;
  size?: number;
}) {
  if (iconUri) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={iconUri}
        alt={symbol}
        width={size}
        height={size}
        style={{ width: size, height: size }}
        className="rounded-full object-cover border border-[var(--border)] shrink-0"
      />
    );
  }
  return (
    <div
      style={{ width: size, height: size }}
      className="rounded-full bg-[var(--card-hover)] border border-[var(--border)] flex items-center justify-center shrink-0"
    >
      <span
        className="font-mono text-[var(--text-muted)]"
        style={{ fontSize: size / 3 }}
      >
        {symbol.trim().slice(0, 3).toUpperCase() || "◆"}
      </span>
    </div>
  );
}
