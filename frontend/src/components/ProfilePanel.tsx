"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useWallet } from "@aptos-labs/wallet-adapter-react";
import { CoinIcon } from "@/components/CoinIcon";
import Identity from "@/components/Identity";
import { useLaunchpad } from "@/lib/launchpad";
import { explorerUrl } from "@/lib/config";
import {
  PROFILE_MAX,
  byteLength,
  fetchProfile,
  sanitizeAvatar,
  useProfile,
  MAX_UPLOAD_BYTES,
} from "@/lib/profile";
import {
  fetchCreatedCoins,
  fetchHeldCoins,
  fetchCreatorFees,
  fetchWalletBalances,
  formatNumber,
  formatPrice,
  formatUsd,
  marketCapUsd,
  type CoinListItem,
} from "@/lib/data";
import { APT_USD_FALLBACK, fetchAptPriceUsd } from "@/lib/price";
import { TOKEN_DECIMALS_SCALE } from "@/lib/config";

type Tab = "profile" | "holdings" | "launches" | "fees";

export default function ProfilePanel({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const { account } = useWallet();
  const address = account?.address?.toString() ?? "";
  const me = useProfile(address);
  /** The same claim path the coin page uses; it resolves only after confirmation. */
  const { claimCreatorFees } = useLaunchpad();

  const [tab, setTab] = useState<Tab>("profile");
  const [created, setCreated] = useState<CoinListItem[]>([]);
  const [held, setHeld] = useState<CoinListItem[]>([]);
  const [fees, setFees] = useState<{ token: CoinListItem; amount: number }[]>([]);
  /** The wallet's own balances, in base units, for valuing what it holds. */
  const [balances, setBalances] = useState<Record<string, number> | null>(null);
  const [loading, setLoading] = useState(false);
  /** APT/USD, for converting APT-quoted market caps to dollars. */
  const [aptUsd, setAptUsd] = useState(APT_USD_FALLBACK);

  const load = useCallback(async () => {
    if (!address) return;
    setLoading(true);
    try {
      const [c, h, f, b] = await Promise.all([
        fetchCreatedCoins(address),
        fetchHeldCoins(address),
        fetchCreatorFees(address),
        fetchWalletBalances(address).catch(() => null),
      ]);
      setCreated(c);
      setHeld(h);
      setFees(f);
      setBalances(b);
    } finally {
      setLoading(false);
    }
  }, [address]);

  useEffect(() => {
    if (open) load();
  }, [open, load]);

  useEffect(() => {
    if (!open) return;
    const id = setInterval(load, 10_000);
    return () => clearInterval(id);
  }, [open, load]);

  /** APT/USD for the market-cap figures. Refreshed a minute at a time. */
  useEffect(() => {
    let alive = true;
    const tick = () =>
      fetchAptPriceUsd().then((p) => {
        if (alive) setAptUsd(p);
      });
    tick();
    const id = setInterval(tick, 60_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);

  if (!open) return null;

  /**
   * Claimable creator fees, kept per quote asset. A coin paired with USDC pays
   * its creator in USDC, so adding the two assets into one number would be
   * adding different things; each one is reported with its own symbol.
   */
  const feesByAsset = fees.reduce<Record<string, number>>((acc, f) => {
    const symbol = f.token.quoteSymbol || "APT";
    acc[symbol] = (acc[symbol] ?? 0) + f.amount;
    return acc;
  }, {});
  const feesText = (dp: number): string =>
    Object.entries(feesByAsset)
      .map(([symbol, amount]) => `${amount.toFixed(dp)} ${symbol}`)
      .join(" + ") || "0";

  /** One holding's worth, in dollars, from the wallet's own balance. */
  const coinValue = (c: CoinListItem, raw: number): number => {
    const amount = raw / TOKEN_DECIMALS_SCALE;
    const price = c.venue && c.venue.price > 0 ? c.venue.price : c.price;
    return marketCapUsd(c.quote, amount * price, aptUsd);
  };

  /**
   * What this wallet's balances are worth: APT plus every Uptop coin it holds,
   * at the price each one trades at.
   *
   * This stat used to be the sum of the coins' market caps — every coin's whole
   * supply, priced — which is a fact about the coins rather than about the
   * wallet, and on a wallet profile it read as a portfolio figure. It printed
   * ~$38k for a wallet holding about $60.
   */
  const holdingsValue =
    (balances ? ((balances["0x1::aptos_coin::aptoscoin"] ?? 0) / 1e8) * aptUsd : 0) +
    (balances
      ? held.reduce((sum, c) => sum + coinValue(c, balances[c.address.toLowerCase()] ?? 0), 0)
      : 0);

  return (
    <div className="fixed inset-0 z-50 flex">
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose} />
      <div className="relative ml-auto w-full max-w-xl bg-[var(--bg)] h-full overflow-y-auto shadow-2xl border-l border-[var(--border)]">
        {/* Header */}
        <div className="sticky top-0 bg-[var(--bg)]/90 backdrop-blur-md border-b border-[var(--border)] p-5 flex items-center justify-between z-10">
          <div className="flex items-center gap-3 min-w-0">
            <Identity address={address} profile={me} size={40} showAddress />
          </div>
          <button
            onClick={onClose}
            className="btn btn-secondary text-sm py-1.5"
          >
            Close
          </button>
        </div>

        {/* Stats */}
        <div className="grid grid-cols-2 gap-3 p-5 pb-0">
          <MiniStat label="Tokens" value={formatNumber(held.length)} />
          <MiniStat label="Launches" value={formatNumber(created.length)} />
          <MiniStat label="Fees claimable" value={feesText(3)} accent="var(--buy)" />
          <MiniStat
            label="Holdings value"
            value={formatUsd(holdingsValue)}
            title="Your own balances at today's prices: APT plus every Uptop coin you hold. It is not the market cap of anything."
          />
        </div>

        {/* Tabs */}
        <div className="flex gap-1 px-5 mt-4 border-b border-[var(--border)]">
          {(
            [
              ["profile", "Profile"],
              ["holdings", `Holdings ${held.length}`],
              ["launches", `Launches ${created.length}`],
              ["fees", "Creator fees"],
            ] as [Tab, string][]
          ).map(([t, label]) => (
            <button
              key={t}
              onClick={() => setTab(t)}
              className={`px-4 py-2 text-sm font-medium transition-colors ${
                tab === t
                  ? "text-[var(--primary)] border-b-2 border-[var(--primary)] -mb-px"
                  : "text-[var(--text-muted)] hover:text-[var(--text)]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Content */}
        <div className="p-5">
          {tab === "profile" && <ProfileForm address={address} />}
          {tab !== "profile" &&
            (loading ? (
              <p className="text-center py-12 text-sm text-[var(--text-muted)]">
                Loading…
              </p>
            ) : (
              <>
                {tab === "holdings" && (
                  <CoinList
                    rows={held}
                    empty="You do not hold any Uptop coins yet."
                    aptUsd={aptUsd}
                    balances={balances}
                  />
                )}
                {tab === "launches" && (
                  <CoinList
                    rows={created}
                    empty="You have not launched any coins yet."
                    aptUsd={aptUsd}
                  />
                )}
                {tab === "fees" && (
                  <FeesList fees={fees} totalText={feesText(4)} onClaim={claimCreatorFees} onClaimed={load} />
                )}
              </>
            ))}
        </div>
      </div>
    </div>
  );
}

/**
 * The profile editor. Everything here is written to the chain by `set_profile`,
 * signed by the wallet itself, so the name and avatar are visible to everyone
 * on every page that shows the address.
 *
 * An avatar can be a preset (an id like "p7", drawn in code), an https URL, or
 * an uploaded file. An upload is downsized to a small webp data URI and written
 * with the profile, so it is public: every page that shows the wallet shows the
 * picture, not just the browser that picked it. Nothing is written until Save.
 */
function ProfileForm({ address }: { address: string }) {
  const { setProfile, clearProfile, isLoading } = useLaunchpad();
  const saved = useProfile(address);

  const [name, setName] = useState("");
  /** The avatar stored on chain today. */
  const [avatar, setAvatar] = useState("");
  /** A picture picked in this form, not saved yet. Shown as a preview only. */
  const [upload, setUpload] = useState<string | null>(null);
  const [msg, setMsg] = useState("");
  const [txHash, setTxHash] = useState("");
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  /** True once the name field has been typed in. Only the name decides whether
   *  the stored value may overwrite it; picking a picture must not freeze the
   *  form on an empty name, which is what left Save greyed out. */
  const [nameDirty, setNameDirty] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  /** Load the stored profile into the form, once, and whenever it changes
   *  underneath us (a save from another tab). Typing stops the overwrite. */
  useEffect(() => {
    if (nameDirty) return;
    setName(saved?.name ?? "");
    setAvatar(saved?.avatar ?? "");
  }, [saved, nameDirty]);

  const nameBytes = byteLength(name);
  const tooLong =
    nameBytes > PROFILE_MAX.name || byteLength(avatar) > PROFILE_MAX.avatar;

  const onPickFile = async (file?: File) => {
    if (!file) return;
    if (file.size > MAX_UPLOAD_BYTES) {
      setMsg(`That image is ${Math.round(file.size / 1000)}KB. Keep it under ${MAX_UPLOAD_BYTES / 1000}KB.`);
      return;
    }
    try {
      // Nothing leaves the browser here: the picture is only prepared. It goes
      // on chain when Save is pressed, which is also when anyone else sees it.
      const uri = await toAvatarDataUri(file);
      setUpload(uri);
      setDirty(true);
      setMsg("Ready. Press Save to put it on your profile.");
    } catch {
      setMsg("Could not read that image. Try a PNG or JPG.");
    }
  };

  const onSave = async () => {
    setBusy(true);
    setMsg("");
    setTxHash("");
    try {
      const res = await setProfile({
        name: name.trim(),
        avatar: sanitizeAvatar(upload ?? avatar),
        // The module still stores these, so a save writes them empty: the form
        // no longer offers a bio, an X handle or a website.
        bio: "",
        xHandle: "",
        website: "",
      });
      setTxHash(res.hash);
      await fetchProfile(address, true);
      // The picture is on chain now, so the pending pick and the typed-name flag
      // both reset and Save goes back to its resting state.
      setUpload(null);
      setNameDirty(false);
      setDirty(false);
      setMsg("Saved on chain.");
    } catch (e) {
      setMsg(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const onRemove = async () => {
    setBusy(true);
    setMsg("");
    setTxHash("");
    try {
      const res = await clearProfile();
      setTxHash(res.hash);
      setDirty(false);
      await fetchProfile(address, true);
      setMsg("Profile removed. Your address shows again.");
    } catch (e) {
      setMsg(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const touch = <T,>(set: (v: T) => void) => (v: T) => {
    setDirty(true);
    set(v);
  };

  return (
    <div className="space-y-4">
      <p className="text-xs text-[var(--text-muted)]">
        Your name and avatar are stored on chain and show everywhere your wallet
        appears: your coins, the trade list, the holder list and the leaderboard.
        Only your wallet can change them.
      </p>

      <Field label="Display name" hint={`${nameBytes} of ${PROFILE_MAX.name} bytes`}>
        <input
          value={name}
          onChange={(e) => {
            setNameDirty(true);
            touch(setName)(e.target.value);
          }}
          placeholder="Name shown next to your address"
          className="input text-sm py-2 w-full"
        />
      </Field>

      <div>
        <div className="mb-2 flex items-center justify-between">
          <span className="text-xs font-medium text-[var(--text)]">
            Avatar
          </span>
          <span className="text-[10px] text-[var(--text-dim)]">
            {upload ? "not saved yet" : avatar ? "saved" : "none"}
          </span>
        </div>

        <div className="flex items-center gap-3">
          {(upload ?? avatar) && /^(https:\/\/|data:image\/)/i.test(upload ?? avatar) && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={upload ?? avatar}
              alt="Avatar preview"
              width={40}
              height={40}
              className="h-10 w-10 shrink-0 rounded-xl object-cover"
            />
          )}
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            className="hidden"
            onChange={(e) => onPickFile(e.target.files?.[0])}
          />
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            className="btn btn-secondary text-sm"
          >
            Upload avatar
          </button>
          {upload && (
            <button
              type="button"
              onClick={() => {
                setUpload(null);
                setDirty(true);
                setMsg("Picture cleared. Press Save to remove it from your profile.");
              }}
              className="text-[10px] text-[var(--text-dim)] underline"
            >
              remove upload
            </button>
          )}
        </div>
      </div>

      {tooLong && (
        <p className="text-xs" style={{ color: "var(--sell)" }}>
          One of the fields is over its byte limit. A Vietnamese character or an
          emoji counts as two to four bytes.
        </p>
      )}

      <div className="flex items-center gap-2">
        <button
          onClick={onSave}
          disabled={busy || isLoading || tooLong || !dirty}
          className="btn btn-primary text-sm disabled:opacity-40"
        >
          {busy ? "Saving…" : "Save"}
        </button>
        <button
          onClick={onRemove}
          disabled={busy || isLoading || !saved}
          className="btn btn-secondary text-sm disabled:opacity-40"
          title={saved ? "Delete the profile stored on chain" : "No profile stored"}
        >
          Remove
        </button>
      </div>

      {msg && <p className="text-xs text-[var(--text-muted)]">{msg}</p>}
      {txHash && (
        <a
          href={explorerUrl("txn", txHash)}
          target="_blank"
          rel="noreferrer noopener"
          className="inline-block text-xs text-[var(--primary)] underline"
        >
          Check on explorer
        </a>
      )}
    </div>
  );
}


/**
 * Downsize a picked picture into a data URI that fits the profile's 16 KB field.
 *
 * Tries a square crop at a few sizes and qualities and keeps the largest frame
 * that fits, so the avatar is as sharp as the limit allows. WebP first, JPEG as
 * the fallback for browsers that cannot encode it.
 */
async function toAvatarDataUri(file: File, budget = 15_800): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const tries = [
    { size: 256, q: 0.86 },
    { size: 224, q: 0.84 },
    { size: 192, q: 0.82 },
    { size: 160, q: 0.8 },
    { size: 128, q: 0.74 },
    { size: 96, q: 0.7 },
    { size: 72, q: 0.62 },
    { size: 56, q: 0.55 },
  ];
  let best = "";
  for (const { size, q } of tries) {
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas unavailable");
    const scale = Math.max(size / bitmap.width, size / bitmap.height);
    const w = bitmap.width * scale;
    const h = bitmap.height * scale;
    ctx.drawImage(bitmap, (size - w) / 2, (size - h) / 2, w, h);
    let out = canvas.toDataURL("image/webp", q);
    if (!out.startsWith("data:image/webp")) out = canvas.toDataURL("image/jpeg", q);
    best = out;
    if (out.length <= budget) return out;
  }
  if (best.length > 16_000) throw new Error("Image too large");
  return best;
}

/** A wallet's own refusal text is long; show the part that is actionable. */
function errorText(e: unknown): string {
  const s = e instanceof Error ? e.message : String(e);
  if (/E_NAME_TOO_LONG/.test(s)) return "That name is too long for the module.";
  if (/E_NAME_EMPTY/.test(s)) return "A display name is required.";
  if (/E_AVATAR_TOO_LONG/.test(s)) return "That avatar value is too long.";
  if (/User rejected|rejected by user/i.test(s)) return "You cancelled the signature.";
  return s.length > 220 ? s.slice(0, 220) + "…" : s;
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1.5 flex items-center justify-between">
        <span className="text-xs font-medium text-[var(--text-muted)]">{label}</span>
        {hint && <span className="text-[10px] text-[var(--text-dim)]">{hint}</span>}
      </span>
      {children}
    </label>
  );
}

function MiniStat({
  label,
  value,
  accent,
  title,
}: {
  label: string;
  value: string;
  accent?: string;
  title?: string;
}) {
  return (
    <div className="panel p-3" title={title}>
      <div className="font-mono text-lg font-semibold" style={{ color: accent ?? "var(--text)" }}>
        {value}
      </div>
      <div className="text-xs text-[var(--text-muted)] mt-0.5">{label}</div>
    </div>
  );
}

function CoinList({
  rows,
  empty,
  aptUsd,
  balances,
}: {
  rows: CoinListItem[];
  empty: string;
  aptUsd: number;
  /** With balances, a row reads as the holding it is: how much, and what it is
      worth. Without them it describes the coin: its price, and its market cap. */
  balances?: Record<string, number> | null;
}) {
  if (!rows.length) return <Empty text={empty} />;
  return (
    <div className="space-y-2">
      {rows.map((c) => {
        const raw = balances?.[c.address.toLowerCase()] ?? 0;
        const amount = raw / TOKEN_DECIMALS_SCALE;
        const price = c.venue && c.venue.price > 0 ? c.venue.price : c.price;
        return (
          <Link
            key={c.address}
            href={`/token?address=${c.address}`}
            className="panel p-3 flex items-center justify-between hover:border-[var(--primary)]/50 transition-colors"
          >
            <div className="flex items-center gap-3">
              <CoinIcon iconUri={c.iconUri} symbol={c.symbol} size={32} />
              <div>
                <div className="font-display font-semibold text-sm text-[var(--text)]">{c.name}</div>
                <div className="font-mono text-xs text-[var(--text-muted)]">${c.symbol}</div>
              </div>
            </div>
            <div className="text-right">
              {balances ? (
                <>
                  <div className="font-mono text-sm text-[var(--text)]">
                    {formatNumber(amount)} {c.symbol}
                  </div>
                  <div className="text-xs text-[var(--text-muted)]">
                    {formatUsd(marketCapUsd(c.quote, amount * price, aptUsd))}
                  </div>
                </>
              ) : (
                <>
                  <div className="font-mono text-sm text-[var(--text)]">
                    {formatPrice(price)} {c.quoteSymbol}
                  </div>
                  <div className="text-xs text-[var(--text-muted)]">
                    {formatUsd(marketCapUsd(c.quote, c.marketCap, aptUsd))} mcap
                  </div>
                </>
              )}
            </div>
          </Link>
        );
      })}
    </div>
  );
}

function FeesList({
  fees,
  totalText,
  onClaim,
  onClaimed,
}: {
  fees: { token: CoinListItem; amount: number }[];
  totalText: string;
  /** Claims one coin's creator fees; resolves after the chain confirms it. */
  onClaim: (token: string) => Promise<unknown>;
  /** Re-reads the panel's data once a claim lands. */
  onClaimed: () => Promise<void>;
}) {
  /** Token address whose claim is in flight, or "" when idle. */
  const [claiming, setClaiming] = useState<string>("");
  /** Token address whose claim just settled, so its row can say so. */
  const [claimed, setClaimed] = useState<string>("");
  const [claimError, setClaimError] = useState<string>("");

  /**
   * Claim one coin's creator fees.
   *
   * `onClaim` is `claimCreatorFees`, which awaits `waitForTransaction` before
   * it resolves — so "Claimed" appears only on a confirmed transaction, and a
   * rejected signature or a failed transaction shows its message instead.
   */
  const claim = async (token: string) => {
    if (claiming) return;
    setClaimError("");
    setClaimed("");
    setClaiming(token);
    try {
      await onClaim(token);
      setClaimed(token);
      await onClaimed();
    } catch (e) {
      setClaimError(e instanceof Error ? e.message : "Claim failed");
    } finally {
      setClaiming("");
    }
  };

  if (!fees.length) {
    return (
      <div className="text-center py-12">
        <div className="text-4xl mb-3">◎</div>
        <p className="text-sm text-[var(--text-muted)]">
          No creator fees yet. Fees accrue when people trade your coins.
        </p>
      </div>
    );
  }

  return (
    <div>
      <div className="panel p-4 mb-4" style={{ borderColor: "var(--buy)" }}>
        <div className="text-xs text-[var(--text-muted)]">Total claimable</div>
        <div className="font-mono text-2xl font-bold" style={{ color: "var(--buy)" }}>
          {totalText}
        </div>
      </div>
      <div className="space-y-2">
        {claimError && (
          <p className="mb-2 text-[11px] leading-snug text-red-400 break-words">{claimError}</p>
        )}
        {fees.map((f) => (
          <div
            key={f.token.address}
            className="panel p-3 flex items-center justify-between"
          >
            <div className="flex items-center gap-3">
              <CoinIcon iconUri={f.token.iconUri} symbol={f.token.symbol} size={28} />
              <div>
                <div className="font-display font-semibold text-sm text-[var(--text)]">
                  {f.token.name}
                </div>
                <div className="font-mono text-xs text-[var(--text-muted)]">
                  ${f.token.symbol}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-3">
              <div className="font-mono text-sm" style={{ color: "var(--buy)" }}>
                {f.amount.toFixed(4)} {f.token.quoteSymbol}
              </div>
              {/* Nothing accrued means nothing to claim: the button used to sit
                  there live on a row reading 0.0000, offering a transaction that
                  would do nothing and cost gas. */}
              {f.amount <= 0 ? (
                <span className="px-2 text-xs text-[var(--text-dim)]">-</span>
              ) : (
                <button
                  onClick={() => claim(f.token.address)}
                  disabled={claiming !== "" || claimed === f.token.address}
                  className="btn btn-primary text-xs py-1.5 disabled:opacity-40"
                >
                  {claiming === f.token.address
                    ? "Claiming…"
                    : claimed === f.token.address
                      ? "Claimed"
                      : "Claim"}
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function Empty({ text }: { text: string }) {
  return (
    <div className="text-center py-12">
      <div className="text-4xl mb-3">◈</div>
      <p className="text-sm text-[var(--text-muted)]">{text}</p>
    </div>
  );
}
