"use client";

import { useState, useRef, useCallback, useEffect } from "react";
import Link from "next/link";
import { useWallet } from "@aptos-labs/wallet-adapter-react";
import { WalletButton, useNetworkBlock } from "@/lib/aptos";
import { useLaunchpad } from "@/lib/launchpad";
import { safeHttpUrl } from "@/lib/links";
import { fetchMaxFeeBps, fetchQuoteConfig, fetchSelloutQuoteForPair, type QuoteConfigRead } from "@/lib/data";
import {
  QUOTE_ASSETS,
  QUOTE_GROUPS,
  GRADUATION_VENUES,
  DEFAULT_VENUE_ID,
  venueAllowedMask,
  venuesInMask,
  quoteAssetByKey,
  quoteAssetsInGroup,
  DEFAULT_QUOTE_KEY,
  type QuoteGroupId,
  FEE_MODES,
  feeMode,
  explorerUrl,
  quoteAsset,
  DEFAULT_FEE_BPS,
  MAX_FEE_BPS,
  platformBpsFor,
  destinationBpsFor,
  formatBps,
  totalBuyBps,
  CURVE_TOKENS, graduationQuoteUnits,
  POOL_TOKENS,
  FULLNODE_URL,
  NETWORK,
  NETWORK_NAME,
  NETWORK_LABEL,
} from "@/lib/config";

/**
 * Read the new coin's address out of the confirmed create transaction.
 *
 * `create_coin` emits `CoinCreated { token, creator, name, symbol, quote }`;
 * `data.token` is the new coin's contract address, so the success screen can
 * send the user straight to its trade page. Returns null on any failure — the
 * caller falls back to the board rather than leaving a dead end.
 */
async function resolveCreatedToken(hash: string): Promise<string | null> {
  try {
    const res = await fetch(`${FULLNODE_URL}/v1/transactions/by_hash/${hash}`);
    if (!res.ok) return null;
    const tx = await res.json();
    const events: Array<{ type?: string; data?: { token?: unknown } }> =
      tx?.events ?? [];
    const ev = events.find((e) =>
      (e?.type ?? "").endsWith("::launchpad::CoinCreated")
    );
    const token = ev?.data?.token;
    return typeof token === "string" && token.startsWith("0x") ? token : null;
  } catch {
    return null;
  }
}

/**
 * Resize an uploaded image into a square data URI.
 *
 * The URL is stored in the coin's CoinInfo, which the app reads. The Aptos
 * framework caps a fungible asset's own icon field at 512 bytes, so an inline
 * image can rarely go there — the contract leaves that field empty in that
 * case rather than aborting the launch. Wallets and the explorer will
 * therefore usually show no icon for the token; the app shows it.
 *
 * Sizes are tried largest-first until the string fits `budget` characters. The
 * contract allows 24,000 bytes per icon, so the budget stays just under that:
 * the largest frame that fits is the sharpest preview and the sharpest icon.
 */
async function toIconDataUri(
  file: File,
  budget = 23_000
): Promise<{ uri: string; bytes: number; width: number; inWallet: boolean }> {
  const bitmap = await createImageBitmap(file);
  const candidates = [
    { size: 320, q: 0.9 },
    { size: 288, q: 0.88 },
    { size: 256, q: 0.86 },
    { size: 224, q: 0.84 },
    { size: 192, q: 0.82 },
    { size: 160, q: 0.8 },
    { size: 128, q: 0.76 },
    { size: 96, q: 0.7 },
    { size: 64, q: 0.64 },
    { size: 48, q: 0.56 },
    { size: 32, q: 0.5 },
  ];

  let best: { uri: string; width: number } | null = null;

  for (const { size, q } of candidates) {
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
    if (!out.startsWith("data:image/webp")) {
      out = canvas.toDataURL("image/jpeg", q);
    }
    best = { uri: out, width: size };
    if (out.length <= budget) break;
  }

  if (!best) throw new Error("Could not read that image.");
  return {
    uri: best.uri,
    bytes: best.uri.length,
    width: best.width,
    inWallet: best.uri.length <= 512,
  };
}

/** Where an image is pinned, and whether this build has somewhere to pin it.
 *
 * A logo only reaches wallets and the explorer through a short https URL: the
 * framework caps the fungible asset's icon field at 512 bytes and no real image
 * fits that. The upload runs in a serverless function so the Pinata key stays on
 * the server; the browser only ever sees this endpoint. */
const UPLOAD_ENDPOINT =
  process.env.NEXT_PUBLIC_UPLOAD_ENDPOINT ?? "https://uptop-pin.vercel.app/api/pinata";
const CAN_HOST_ICONS = !!UPLOAD_ENDPOINT;

/**
 * Pin the resized icon and return a short https URL for it.
 *
 * Returns null on any failure, including a missing key, so the caller can
 * create the coin anyway instead of blocking a launch on a broken pin.
 */
async function toHostedIconUrl(dataUri: string): Promise<string | null> {
  if (!UPLOAD_ENDPOINT) return null;
  try {
    const blob = await (await fetch(dataUri)).blob();
    // The bytes go up as the body, not as a form: the function reads the raw
    // image and forwards it with the key that only it holds.
    const res = await fetch(UPLOAD_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": blob.type || "image/webp" },
      body: blob,
    });
    if (!res.ok) return null;
    const body = await res.json();
    return typeof body?.url === "string" && /^https:\/\//.test(body.url) ? body.url : null;
  } catch {
    return null;
  }
}

export default function CreateCoin() {
  const { connected } = useWallet();
  /** Non-null when the connected wallet is on a network this app cannot sign for. */
  const networkBlock = useNetworkBlock();
  const { createCoin, isLoading, error } = useLaunchpad();
  /** Where the coin's share of its trade fee goes. Chosen here, fixed after launch. */
  const [mode, setMode] = useState<0 | 1 | 2>(0);
  /** The coin's own total trade fee, in bps from 0 to 200 (0% to 2%). Frozen with the coin. */
  /** The ceiling the DEPLOYED contract enforces, in bps. The chain wins: a
      running package may be older than this app's own slider, and the wallet
      refuses to sign a fee the deployed rule does not accept. */
  const [maxFeeBps, setMaxFeeBps] = useState(MAX_FEE_BPS);

  const [feeBps, setFeeBps] = useState(DEFAULT_FEE_BPS);

  // The deployed package decides the real range; this app's own ceiling is only
  // the target, since a network may still run an older package.
  useEffect(() => {
    let live = true;
    fetchMaxFeeBps().then((v) => {
      if (live && v) setMaxFeeBps(Math.min(v, MAX_FEE_BPS));
    });
    return () => {
      live = false;
    };
  }, []);

  // Keep the slider inside whatever the chain accepts.
  useEffect(() => {
    setFeeBps((v) => Math.min(v, maxFeeBps));
  }, [maxFeeBps]);

  const fileRef = useRef<HTMLInputElement>(null);
  const [icon, setIcon] = useState("");
  const [iconBusy, setIconBusy] = useState(false);
  const [iconErr, setIconErr] = useState("");
  const [iconMeta, setIconMeta] = useState<{ bytes: number; width: number; inWallet: boolean } | null>(null);

  const [name, setName] = useState("");
  const [symbol, setSymbol] = useState("");
  const [description, setDescription] = useState("");
  const [website, setWebsite] = useState("");
  const [twitter, setTwitter] = useState("");
  const [telegram, setTelegram] = useState("");

  /**
   * Which quote asset the coin is priced in, held by `key`: every fungible
   * asset shares the contract's quote kind (2), so the kind alone cannot say
   * which asset was chosen. `quote` is the kind that reaches the chain.
   */
  const [quoteKey, setQuoteKey] = useState<string>(DEFAULT_QUOTE_KEY);
  const [quoteGroup, setQuoteGroup] = useState<QuoteGroupId>("native");
  const quotePick = quoteAssetByKey(quoteKey);
  const quote = quotePick.id;
  const quoteGroupPick = QUOTE_GROUPS.find((g) => g.id === quoteGroup) ?? QUOTE_GROUPS[0];

  /**
   * What the chain's approved list says about the selected asset, and the
   * sell-out target it gives that pair. Both are reads: `null` means the read
   * failed or the package predates the list, and the form then falls back to its
   * own copy rather than promising a pair the chain may refuse.
   */
  const [quoteCfg, setQuoteCfg] = useState<QuoteConfigRead | null>(null);
  const [pairTarget, setPairTarget] = useState<number | null>(null);
  /** The venue the coin's market moves to at sell-out. */
  const [venue, setVenue] = useState<number>(DEFAULT_VENUE_ID);

  /**
   * Read every asset's config and graduation target once, up front.
   *
   * Picking a group used to leave the form waiting on the chain: the availability
   * line and the venue cards redrew themselves a beat after the click, which read
   * as the form flickering. The reads are cached, and there are six assets, so
   * doing them all at mount costs one round of calls and makes every later pick
   * instant.
   */
  useEffect(() => {
    for (const q of QUOTE_ASSETS) {
      fetchQuoteConfig(q.meta).catch(() => undefined);
      fetchSelloutQuoteForPair(q.id, q.meta, q.decimals).catch(() => undefined);
    }
  }, []);

  useEffect(() => {
    let live = true;
    setQuoteCfg(null);
    setPairTarget(null);
    fetchQuoteConfig(quotePick.meta)
      .then((cfg) => {
        if (!live) return;
        setQuoteCfg(cfg);
        // A venue the selected pair cannot use is not offered, so the form is
        // never able to ask for one the contract would refuse. If the default is
        // one of those, the first venue the pair does allow takes its place.
        if (!cfg) return;
        const wired = venuesInMask(cfg.venues).filter(
          (id) => !GRADUATION_VENUES.find((v) => v.id === id)?.off
        );
        if (!wired.includes(venue)) {
          setVenue(wired[0] ?? 0);
        }
      })
      .catch(() => undefined);
    fetchSelloutQuoteForPair(quote, quotePick.meta, quotePick.decimals)
      .then((v) => {
        if (live) setPairTarget(v);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [quote, quotePick.meta, quotePick.decimals]);

  /** Whether the chain will take this pair right now. Unknown reads fall back to
      the interface's own list, which is only ever as permissive as the chain. */
  const quoteUsable = quoteCfg ? quoteCfg.listed && quoteCfg.enabled : quotePick.enabled;
  /** The venues this pair may graduate to, as a bitmask. */
  const venueMask = quoteCfg
    ? quoteCfg.venues
    : // No answer: offer keeping it here and the DEX pool, never Hyperion.
      (1 << 0) | (1 << DEFAULT_VENUE_ID);
  /** The target to show: the chain's figure when it answered, else the mirror. */
  const graduationTarget =
    pairTarget ?? graduationQuoteUnits(quote, quotePick.decimals);
  /** The chosen venue, spelled out for the summary. */
  const venuePick =
    GRADUATION_VENUES.find((v) => v.id === venue) ?? GRADUATION_VENUES[0];

  const [devBuy, setDevBuy] = useState("");

  const [txHash, setTxHash] = useState("");
  const [createdToken, setCreatedToken] = useState<string | null>(null);
  const [localErr, setLocalErr] = useState("");

  const onPickFile = useCallback(async (file: File | undefined) => {
    if (!file) return;
    setIconErr("");
    if (file.size > 5 * 1024 * 1024) {
      setIconErr("Image must be under 5MB.");
      return;
    }
    setIconBusy(true);
    try {
      const r = await toIconDataUri(file);
      setIcon(r.uri);
      setIconMeta({ bytes: r.bytes, width: r.width, inWallet: r.inWallet });
    } catch {
      setIconErr("Could not read that image. Try a PNG or JPG.");
    } finally {
      setIconBusy(false);
    }
  }, []);

  const badUrlField =
    website.trim() && !safeHttpUrl(website)
      ? "Website"
      : twitter.trim() && !safeHttpUrl(twitter)
        ? "X"
        : telegram.trim() && !safeHttpUrl(telegram)
          ? "Telegram"
          : "";

  const canSubmit =
    connected &&
    !networkBlock &&
    // The chain has the last word on the pair: if its approved list refuses this
    // asset, the transaction would abort, so the button does not arm.
    quoteUsable &&
    // The venue must be one this pair may use AND one that is wired on this
    // network: a card that is off can never reach the transaction.
    venueAllowedMask(venueMask, venue) &&
    !GRADUATION_VENUES.find((v) => v.id === venue)?.off &&
    icon &&
    name.trim() &&
    symbol.trim() &&
    !badUrlField &&
    !isLoading &&
    !iconBusy;

  const handleCreate = async () => {
    setLocalErr("");
    if (!canSubmit) return;
    try {
      // The pin comes first: a logo only reaches wallets through a URL, and the
      // chain needs it in the same transaction as the create. A failed pin is
      // not fatal, the coin is created with the inline image only.
      let iconUrl: string | undefined;
      if (CAN_HOST_ICONS) {
        setIconBusy(true);
        iconUrl = (await toHostedIconUrl(icon)) ?? undefined;
        setIconBusy(false);
      }
      const res = await createCoin({
        name: name.trim(),
        symbol: symbol.trim().toUpperCase(),
        iconUri: icon,
        description: description.trim(),
        // Links are stored in the form that survives the allowlist, so a coin
        // created from here carries an http(s) URL or nothing at all.
        website: website.trim() ? safeHttpUrl(website) ?? "" : "",
        twitter: twitter.trim() ? safeHttpUrl(twitter) ?? "" : "",
        telegram: telegram.trim() ? safeHttpUrl(telegram) ?? "" : "",
        quoteId: quote,
        quoteKey,
        venue,
        devBuy: devBuy ? parseFloat(devBuy) : 0,
        feeMode: mode,
        feeBps,
        iconUrl,
      });
      setTxHash(res.hash);
      // Land the user on the new coin's trade page, not the board.
      setCreatedToken(await resolveCreatedToken(res.hash));
    } catch (e: any) {
      setLocalErr(e?.message ?? "Failed to create coin");
    }
  };

  // The chain's own split of the coin's fee, from the slider value. The platform
  // takes a flat 30% of that fee, and the destination below receives the
  // remaining 70%.
  const platformBps = platformBpsFor(feeBps);
  const destinationBps = destinationBpsFor(feeBps);
  /** "X% to the chosen destination": the slider's own number and where the fee
      is routed. The platform's cut is stated once, above the slider. */
  const tradeFeeEquation = `${formatBps(feeBps)} to ${feeMode(mode).label}`;

  if (txHash) {
    return (
      <main className="max-w-2xl mx-auto px-6 py-16 text-center">
        {icon && (
          <img src={icon} alt={name} className="w-24 h-24 rounded-2xl object-cover mx-auto mb-5 border border-[var(--border)]" />
        )}
        <h1 className="font-serif text-3xl font-bold text-[var(--text)] mb-2">
          {name} is live
        </h1>
        <p className="text-[var(--text)]/60 mb-8">
          Created on {NETWORK_NAME} and now trading on its bonding curve.
        </p>

        <div className="panel-warm rounded-lg p-5 text-left mb-6 space-y-2">
          <Row label="Token" value={`${name} ($${symbol})`} />
          <Row label="Quote asset" value={quotePick.symbol} />
          <Row label="Graduates to" value={venuePick.label} />
          <Row
            label="Graduates at"
            value={`${new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(
              graduationTarget
            )} ${quotePick.symbol} raised`}
          />
          <Row
            label="Trade fee"
            value={tradeFeeEquation}
          />
          {devBuy && (
            <Row label="Dev buy" value={`${devBuy} ${quotePick.symbol}`} />
          )}
          <Row label="Network" value={`Aptos ${NETWORK_LABEL}`} />
          <Row label="Transaction" value={`${txHash.slice(0, 10)}…${txHash.slice(-6)}`} mono />
        </div>

        <div className="flex flex-col sm:flex-row gap-3 justify-center">
          {/* One label on both sides of the read. It used to swap from "View on
              the board" to "Trade this coin" a moment after the page appeared,
              which read as the page flickering; now the button simply cannot be
              pressed until the new coin's address is in hand. */}
          {createdToken ? (
            <Link href={`/token?address=${createdToken}`} className="btn-primary">
              Trade this coin
            </Link>
          ) : (
            <button type="button" disabled className="btn-primary opacity-60 cursor-default">
              Trade this coin
            </button>
          )}
          <a href={explorerUrl("txn", txHash)} target="_blank" rel="noopener noreferrer" className="btn-secondary">
            Open in explorer ↗
          </a>
        </div>
      </main>
    );
  }

  return (
    <main className="max-w-[1400px] mx-auto px-6 py-10">
      <div className="mb-8">
        <h1 className="font-serif text-3xl font-bold text-[var(--text)] mb-2">Create a new coin</h1>
        <p className="text-[var(--text)]/60 text-sm">
          One transaction creates the token, sets your fee share, and starts the bonding curve.
        </p>
      </div>

      {!connected ? (
        <div className="panel-warm rounded-lg p-10 text-center">
          <p className="font-serif text-lg text-[var(--text)] mb-4">Connect your wallet to create a coin</p>
          <div className="flex justify-center"><WalletButton /></div>
        </div>
      ) : (
        <div className="grid lg:grid-cols-[1fr_360px] gap-6 items-start">
          {/* One block for the whole form. Five separate floating sections read
              as clutter; these are rows inside a single card. */}
          <div className="panel-warm rounded-lg divide-y divide-[var(--border)]">
            {/* Identity — image beside the fields it belongs to. The mark now
                sits inside the frame rather than on its edge, so the panel no
                longer needs headroom above the frame. */}
            <div className="pt-5 px-5 pb-5 flex flex-col sm:flex-row gap-5">
              <div className="shrink-0">
                <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden"
                  onChange={(e) => onPickFile(e.target.files?.[0])} />
                {/* The empty state is a dashed frame with the prompt and the
                    coin's mark stacked and centred inside it: the words name the
                    action, the mark below them reads as the thing to press, so
                    the whole frame invites a tap. The frame is drawn as an SVG
                    rather than with `border-dashed`, because a CSS dashed border
                    fixes its own dash length and cannot round the dashes' ends:
                    this one is a 10px dash on an 8px gap with round caps, the way
                    the design has it. No `overflow-hidden` here. */}
                <button onClick={() => fileRef.current?.click()}
                  className="relative w-40 h-40 sm:w-44 sm:h-44 flex flex-col items-center justify-center gap-2.5 rounded-[8px] transition-colors">
                  {icon ? (
                    <img src={icon} alt="preview" className="w-full h-full object-cover rounded-[8px]" />
                  ) : (
                    <>
                      <svg className="pointer-events-none absolute inset-0 w-full h-full" viewBox="0 0 176 176" fill="none" aria-hidden>
                        <rect x="1" y="1" width="174" height="174" rx="7"
                          stroke="var(--border)" strokeWidth="1.5" strokeDasharray="10 8" strokeLinecap="round" />
                      </svg>
                      <span className="pointer-events-none text-sm text-[var(--text-muted)]">
                        {iconBusy ? "Processing…" : (<>Upload image <span className="text-[var(--text)]">*</span></>)}
                      </span>
                      <span className="pointer-events-none flex h-10 w-10 items-center justify-center rounded-full border border-[var(--mint)]">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src="/uptop-logo.png" alt="" className="h-6 w-6" />
                      </span>
                    </>
                  )}
                </button>
                {icon && !iconErr && (
                  <button
                    type="button"
                    onClick={() => fileRef.current?.click()}
                    className="mt-2 w-40 sm:w-44 text-[11px] text-[var(--text-muted)] underline underline-offset-2 hover:text-[var(--text)] transition-colors"
                  >
                    Replace image
                  </button>
                )}
                {iconErr && <p className="mt-2 w-40 sm:w-44 text-[11px] text-red-400">{iconErr}</p>}
                {iconMeta && !iconErr && (
                  <p className="mt-2 w-40 sm:w-44 text-[10px] leading-snug text-[var(--text-dim)]">
                    {iconMeta.width}px, {iconMeta.bytes.toLocaleString()} chars
                    {iconMeta.inWallet || CAN_HOST_ICONS
                      ? ", shows in wallets"
                      : ", app only"}
                  </p>
                )}
              </div>

              <div className="flex-1 space-y-3">
                <div className="grid sm:grid-cols-2 gap-3">
                  <Field label="Coin name" required>
                    <input value={name} onChange={(e) => setName(e.target.value)} maxLength={64}
                      placeholder="Name your coin" />
                  </Field>
                  <Field label="Symbol" required>
                    <input value={symbol} onChange={(e) => setSymbol(e.target.value.toUpperCase().slice(0, 10))}
                      maxLength={10} placeholder="APTOS" className="data-mono" />
                  </Field>
                </div>
                <Field label="Description">
                  <textarea value={description} onChange={(e) => setDescription(e.target.value)}
                    rows={2} maxLength={500} placeholder="Optional" />
                </Field>
                <div className="grid sm:grid-cols-3 gap-3">
                  <Field label="Website">
                    <input value={website} onChange={(e) => setWebsite(e.target.value)} placeholder="https://" />
                  </Field>
                  <Field label="X">
                    <input value={twitter} onChange={(e) => setTwitter(e.target.value)} placeholder="x.com/…" />
                  </Field>
                  <Field label="Telegram">
                    <input value={telegram} onChange={(e) => setTelegram(e.target.value)} placeholder="t.me/…" />
                  </Field>
                </div>
                {badUrlField && (
                  <p className="text-[11px] leading-snug text-red-400">
                    {badUrlField} must be an http or https link (for example https://x.com/uptop).
                    Other link types are not accepted.
                  </p>
                )}
              </div>
            </div>

            {/* Market: quote asset (group first, then the asset in it), then the
                optional opening buy */}
            <div className="p-5 space-y-4">
              <div>
                <span className="field-label">Quote asset *</span>

                {/* Pick the family first. Only assets approved for the chain
                    this build talks to can be chosen; everything else is listed
                    with its status and refuses the click. */}
                <div className="flex flex-wrap gap-2 mb-3">
                  {QUOTE_GROUPS.map((g) => {
                    const active = quoteGroup === g.id;
                    return (
                      <button key={g.id} type="button" onClick={() => setQuoteGroup(g.id)}
                        className={`px-3 py-1.5 text-xs rounded-[var(--radius)] border transition-colors ${
                          active
                            ? "border-[var(--text)] bg-[var(--card-hover)] text-[var(--text)]"
                            : "border-[var(--border)] text-[var(--text-muted)] hover:border-[var(--text-dim)] hover:text-[var(--text)]"
                        }`}>
                        {g.label}
                      </button>
                    );
                  })}
                </div>

                {/* One fixed slot for either answer, so picking a group whose
                    assets are not approved yet does not make the rest of the
                    form jump up under the reader's cursor. */}
                <div className="min-h-[84px]">
                  {quoteGroupPick.comingSoon ? (
                    <div className="flex h-full min-h-[84px] flex-col justify-center rounded-[var(--radius)] border border-dashed border-[var(--border)] px-4 py-5 text-center">
                      <span className="block data-mono text-sm text-[var(--text-muted)]">Coming soon</span>
                      <span className="block text-[11px] text-[var(--text-dim)] mt-1">
                        No asset in this group has been approved yet.
                      </span>
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      {quoteAssetsInGroup(quoteGroup).map((q) => {
                        const active = quoteKey === q.key;
                        // The selected asset's availability comes from the chain's
                        // approved list; the others from the interface's own copy.
                        const usable = active ? quoteUsable : q.enabled;
                        return (
                          <button key={q.key} type="button" disabled={!usable}
                            onClick={() => setQuoteKey(q.key)}
                            title={!usable ? q.note : undefined}
                            className={`flex items-start gap-2 rounded-[var(--radius)] border px-3 py-2.5 text-left transition-colors ${
                              !usable
                                ? "border-[var(--border)] opacity-40 cursor-not-allowed"
                                : active
                                  ? "border-[var(--text)] bg-[var(--card-hover)]"
                                  : "border-[var(--border)] hover:border-[var(--text-dim)]"
                            }`}>
                            <img src={q.logo} alt="" width={22} height={22}
                              className="shrink-0 rounded-full mt-0.5" />
                            <span className="min-w-0 flex-1">
                              <span className="block data-mono text-sm text-[var(--text)]">{q.symbol}</span>
                              <span className="block text-[11px] text-[var(--text-dim)] truncate">{q.sub}</span>
                              <span className="block text-[10px] text-[var(--text-dim)] mt-0.5">
                                {usable ? "Available" : q.note}
                              </span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* What is coming to this group, on a line that is always there:
                    an absent footer used to pull everything below it up. */}
                <p className="min-h-[17px] text-[11px] text-[var(--text-dim)] mt-2">
                  {quoteGroupPick.footer ?? ""}
                </p>

                <p className="text-[11px] text-[var(--text-dim)] mt-2">
                  Fixed at creation. Prices and fees are denominated in it.
                </p>
                {!quoteUsable && (
                  <p className="text-[11px] text-[var(--text)] mt-2">
                    This pair is not open for new launches. Pick another asset.
                  </p>
                )}
              </div>

              {/* Where the coin's market goes once the curve sells out. Shown
                  only when the package on chain takes the choice: a package
                  that predates the approved list graduates every coin the same
                  way, so offering the picker there would promise something the
                  chain does not do. The contract decides which venues a pair may
                  use, so one it would refuse is listed and cannot be picked. */}
              {quoteCfg && (
                <div>
                  <span className="field-label">Graduates to *</span>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    {GRADUATION_VENUES.map((v) => {
                      const allowed = venueAllowedMask(venueMask, v.id);
                      /* A venue that is off for this build cannot be picked even
                         when the pair's row allows it: the mask says where a
                         coin MAY go, `off` says whether that road is wired on
                         this network today. Reading only the mask let a testnet
                         launch pick ThalaSwap, which has no pool there. */
                      const pickable = allowed && !v.off;
                      const active = venue === v.id;
                      /* A venue the package refuses for this pair and one that is
                         not open to anyone are different answers, and the card
                         says which: blaming the quote asset for Hyperion being
                         unwired would send a creator looking for the wrong fix. */
                      const note = v.off
                        ? v.sub
                        : allowed
                          ? v.sub
                          : "Not for this pair";
                      return (
                        <button key={v.id} type="button" disabled={!pickable}
                          onClick={() => setVenue(v.id)}
                          title={!pickable ? note : undefined}
                          className={`rounded-[var(--radius)] border px-3 py-2.5 text-left transition-colors ${
                            !pickable
                              ? "border-[var(--border)] opacity-40 cursor-not-allowed"
                              : active
                                ? "border-[var(--text)] bg-[var(--card-hover)]"
                                : "border-[var(--border)] hover:border-[var(--text-dim)]"
                          }`}>
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img
                            src={v.logo}
                            alt=""
                            className="mb-2 h-7 w-7 rounded-[var(--radius)] object-contain"
                          />
                          <span className="block data-mono text-sm text-[var(--text)]">{v.label}</span>
                          <span className="block text-[11px] text-[var(--text-dim)] truncate">
                            {note}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[11px] text-[var(--text-dim)] mt-2">
                    Fixed at creation, like the quote asset. A market cannot be
                    moved after the curve sells out.
                  </p>
                </div>
              )}

              <div className="flex gap-2 items-stretch">
                <Field label={`Opening buy (optional), ${quotePick.symbol}`} className="flex-1">
                  <input type="number" value={devBuy} onChange={(e) => setDevBuy(e.target.value)}
                    placeholder="0.00" className="data-mono" />
                </Field>
                <div className="flex gap-2">
                  {["1", "5", "10", "50"].map((v) => (
                    <button key={v} onClick={() => setDevBuy(v)}
                      className="w-12 text-xs rounded-[var(--radius)] border border-[var(--border)] text-[var(--text-muted)] transition-colors hover:border-[var(--text-dim)] hover:text-[var(--text)]">
                      {v}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* The coin's fee and where its share goes. These are inputs, so they
                belong in the form column with the rest of what the creator fills
                in, not in the reading column: on a phone the reading column comes
                after everything, which put these controls behind the whole form. */}
            <div className="p-5 space-y-5">
              <div>
                <div className="flex items-baseline justify-between gap-3 mb-1">
                  <span className="field-label">Your trade fee</span>
                  <span className="data-mono text-sm font-semibold text-[var(--text)]">
                    {formatBps(feeBps)}
                  </span>
                </div>
                <p className="text-[11px] text-[var(--text-dim)] mb-3">
                  What this coin charges on every trade in {quotePick.symbol}, from
                  0% to {formatBps(maxFeeBps)}. The platform&apos;s fee is 0% to{" "}
                  {formatBps(platformBpsFor(maxFeeBps))} per trade, taken out of that fee, never on
                  top. Fixed once the coin is live.
                </p>
                <input
                  type="range"
                  min={0}
                  max={maxFeeBps}
                  step={10}
                  value={feeBps}
                  onChange={(e) => setFeeBps(Number(e.target.value))}
                  className="w-full accent-[var(--text)]"
                  aria-label="Coin trade fee in percent"
                />
                <div className="flex justify-between text-[10px] text-[var(--text)]/40 mt-1">
                  <span>0%</span>
                  <span>{formatBps(maxFeeBps)}</span>
                </div>
              </div>

              <div>
                <span className="field-label">Where the coin fee goes</span>
                <p className="text-[11px] text-[var(--text-dim)] mb-2">
                  The coin&apos;s fee, less the platform&apos;s share of it, goes to the
                  destination you pick here. It is fixed once the coin is live.
                </p>
                <div className="space-y-2">
                  {FEE_MODES.map((m) => {
                    const active = mode === m.id;
                    return (
                      <button
                        key={m.id}
                        onClick={() => setMode(m.id)}
                        aria-pressed={active}
                        className={`w-full rounded-[var(--radius)] border px-3.5 py-2.5 text-left transition-colors ${
                          active
                            ? "border-[var(--text)] bg-[var(--card-hover)]"
                            : "border-[var(--border)] hover:border-[var(--text-dim)]"
                        }`}
                      >
                        <span className="flex items-center justify-between gap-3">
                          <span className="text-sm text-[var(--text)]">{m.label}</span>
                          <span className="font-mono text-[11px] text-[var(--text-dim)]">
                            {m.sub}
                          </span>
                        </span>
                        {active && (
                          <span className="mt-1.5 block text-[11px] leading-snug text-[var(--text-muted)]">
                            {m.body}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Errors and the action, together at the end of the form. The bar
                sticks to the bottom of the screen, so the button stays reachable
                while the form is being filled instead of sitting past everything. */}
            <div className="sticky bottom-0 z-10 space-y-3 border-t border-[var(--border)] bg-[var(--bg)]/95 p-5 backdrop-blur">
              {networkBlock && (
                <div className="p-3 bg-yellow-500/10 border border-yellow-500/30 rounded-lg text-yellow-500 text-xs break-words">
                  {networkBlock}
                </div>
              )}

              {(localErr || error) && (
                <div className="p-3 bg-red-500/10 border border-red-500/30 rounded-lg text-red-400 text-xs break-words">
                  {localErr || error}
                </div>
              )}

              <button onClick={handleCreate} disabled={!canSubmit}
                className="btn-primary w-full py-3 disabled:opacity-40">
                {isLoading ? "Creating…" : "Create coin"}
              </button>

              {/* The one place a creator commits money, so the risk page is one
                  click from here and not only from the footer. */}
              <p className="text-[11px] text-[var(--text-dim)] text-center">
                By creating a coin you agree to the{" "}
                <a href="/terms" className="underline underline-offset-2 hover:text-[var(--text)]">
                  terms and risk
                </a>
                . It costs a small fee in APT, charged once.
              </p>
            </div>
          </div>

          {/* Sidebar: reading only. Everything the creator fills in stays in the
              form column, so this never grows past a screen and the action is
              never pushed out of reach. */}
          <aside className="lg:sticky lg:top-24 space-y-4">
            <div className="panel-warm rounded-lg p-5">
              <div className="text-xs text-[var(--text)]/50 mb-3">Preview</div>
              <div className="flex items-center gap-4 mb-4">
                {icon ? (
                  <img src={icon} alt={name} className="w-14 h-14 rounded-xl object-cover border border-[var(--border)]" />
                ) : (
                  // Until the creator uploads one, the mark stands in. A coin
                  // emoji here read as a black smudge on the dark panel.
                  <img
                    src="/aptos-coin.svg"
                    alt="Aptos"
                    width={56}
                    height={56}
                    className="w-14 h-14 rounded-full border border-[var(--border)]"
                  />
                )}
                <div>
                  <div className="font-serif text-lg font-bold text-[var(--text)]">
                    {name || "Coin name"}
                  </div>
                  <div className="data-mono text-sm text-[var(--text)]/60">
                    ${symbol || "TICKER"}
                  </div>
                </div>
              </div>
              <p className="text-sm text-[var(--text)]/70 mb-4 min-h-[36px]">
                {description || "Description will appear here."}
              </p>
              <div className="border-t border-[var(--border)] pt-4 space-y-2 text-sm">
                <Row label="Quote" value={quotePick.symbol} />
                <Row label="Trade fee" value={tradeFeeEquation} />
                <Row
                  label="Graduates at"
                  value={`${new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(
                    graduationTarget
                  )} ${quotePick.symbol} raised`}
                />
                <Row label="Curve sells" value={`${CURVE_TOKENS.toLocaleString()} (80% of supply)`} />
                <Row label="Reserved for the pool" value={`${POOL_TOKENS.toLocaleString()} (20%)`} />
                <Row label="Total supply" value={(CURVE_TOKENS + POOL_TOKENS).toLocaleString()} />
                {quoteCfg && (
                  <Row label="Graduates to" value={venuePick.label} icon={venuePick.logo} />
                )}
              </div>
            </div>

            {/* The creator's fee and its destination are inputs, so they live in
                the form column above. This column only reports. */}

            {/* Cost breakdown, shown before the wallet confirmation. Network
                gas and the optional dev buy are separate. */}
            <div className="panel-warm rounded-lg p-5">
              <div className="mb-3 text-sm font-medium text-[var(--text)]">What you pay</div>
              <div className="space-y-2 text-sm">
                <Row label="Network gas" value="Estimated by your wallet at signing" />
                {devBuy && (
                  <Row
                    label="Opening buy (optional)"
                    value={`${devBuy} ${quotePick.symbol}`}
                  />
                )}
                <Row label="Trade fee" value={tradeFeeEquation} />
              </div>
            </div>

          </aside>
        </div>
      )}
    </main>
  );
}

/**
 * One box per field. The caption lives inside the same container as the
 * control, so a single value never reads as two stacked fields.
 *
 * It is a <label>, so clicking the caption focuses the control for free.
 */
function Field({
  label,
  required,
  className,
  children,
}: {
  label: string;
  required?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <label className={`field ${className ?? ""}`}>
      <span className="field-label">
        {label}
        {required && <span className="text-[var(--text-muted)]"> *</span>}
      </span>
      {children}
    </label>
  );
}

function Row({ label, value, mono, icon }: { label: string; value: string; mono?: boolean; icon?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      {/*
        The label never shrinks and never wraps, and the value is right aligned
        and allowed to wrap inside its own column. Before this, a long value
        squeezed its label until "Trade fee" broke into "Trade" over "fee" and
        each row started and ended at a different x.
      */}
      <span className="shrink-0 whitespace-nowrap text-[var(--text)]/60">{label}</span>
      <span
        className={`min-w-0 text-right ${mono ? "data-mono text-[var(--text)]" : "text-[var(--text)]"}`}
      >
        {icon && (
          // The venue's own mark, so the row reads at a glance instead of
          // naming a DEX in text alone.
          <img
            src={icon}
            alt=""
            className="mr-1.5 inline-block h-4 w-4 rounded-full object-cover align-[-3px]"
          />
        )}
        {value}
      </span>
    </div>
  );
}
