"use client";

/**
 * The profile module: a name, an avatar, a bio and a self-declared X handle per
 * wallet, stored on chain by the `profile` module of the same package.
 *
 * Two kinds of read. A single address goes through the shared view cache. A page
 * of addresses (holders, trades, a leaderboard) goes through ONE `profiles_of`
 * call, because one view per row would be a hundred calls for one page.
 *
 * The X handle is NOT verified: nothing on chain can prove a wallet owns an X
 * account, and this static site has no server that could check. The UI says so.
 */

import { useEffect, useState } from "react";
import { FULLNODE_ENDPOINT, fn } from "./config";
import { view, VIEW_TTL_MS } from "./view";

/** The profile module's fully-qualified function ids. */
export const profileFn = (name: string) => fn("profile", name);

export interface Profile {
  address: string;
  name: string;
  /** A preset id ("p1".."p12"), or an https URL. Empty when unset. */
  avatar: string;
  bio: string;
  /** Without the leading "@". Self-declared, never verified. */
  xHandle: string;
  website: string;
  updatedAt: number;
  edits: number;
}

/** Byte limits, mirroring `profile.move`. These are BYTES: a Vietnamese
 *  character or an emoji costs two to four of them, so the counters in the form
 *  must count bytes, not characters. */
export const PROFILE_MAX = {
  name: 48,
  // Bytes, and the contract allows 16 KB: an uploaded picture is downsized to a
  // small webp data URI and stored with the profile, so everyone sees it.
  avatar: 16_000,
  bio: 240,
  handle: 30,
  website: 200,
} as const;

export function byteLength(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** The raw file a phone or camera hands over can be several megabytes; it is
 *  downsized before saving, so this only rejects absurd inputs. */
export const MAX_UPLOAD_BYTES = 8_000_000;

/** Twelve avatars drawn from two colours each, so storing one costs the caller
 *  only an id like "p7" and nothing has to be hosted anywhere. */
export const PRESET_AVATARS: { id: string; from: string; to: string }[] = [
  { id: "p1", from: "#35D07F", to: "#065F46" },
  { id: "p2", from: "#4C9AFF", to: "#1E3A8A" },
  { id: "p3", from: "#FF5C5C", to: "#7F1D1D" },
  { id: "p4", from: "#A78BFA", to: "#4C1D95" },
  { id: "p5", from: "#F59E0B", to: "#78350F" },
  { id: "p6", from: "#22D3EE", to: "#155E75" },
  { id: "p7", from: "#F472B6", to: "#831843" },
  { id: "p8", from: "#84CC16", to: "#365314" },
  { id: "p9", from: "#FB923C", to: "#7C2D12" },
  { id: "p10", from: "#8B5CF6", to: "#312E81" },
  { id: "p11", from: "#14B8A6", to: "#134E4A" },
  { id: "p12", from: "#E879F9", to: "#701A75" },
];

export function presetColors(id: string): { from: string; to: string } | null {
  const hit = PRESET_AVATARS.find((p) => p.id === id);
  return hit ? { from: hit.from, to: hit.to } : null;
}

/** Deterministic hue for the fallback identicon: same address, same face. */
export function addressHue(address: string): number {
  let h = 0;
  const a = (address || "").replace(/^0x/, "").toLowerCase();
  for (let i = 0; i < a.length; i++) h = (h * 31 + a.charCodeAt(i)) % 360;
  return h;
}

/** The two letters an address falls back to when it has no avatar. */
export function addressInitials(address: string): string {
  return (address || "").replace(/^0x/, "").slice(0, 2).toUpperCase();
}

// ============================================================
// An upload lives in THIS browser only
// ============================================================

/**
 * Uploads now go on chain as a small data URI, so everyone sees them. These two
 * readers stay for browsers that saved an upload before that change: the local
 * copy still wins for its owner, and is dropped on the next save.
 */

// ============================================================
// Cache and subscriptions
// ============================================================

const TTL_MS = 60_000;
const cache = new Map<string, { p: Profile | null; at: number }>();
const listeners = new Set<() => void>();

function notify() {
  for (const l of listeners) l();
}

export function subscribeProfiles(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const key = (a: string) => (a || "").toLowerCase();

export function cachedProfile(address: string): Profile | null {
  return cache.get(key(address))?.p ?? null;
}

/** Fresh values for a list, used by the hook to build its map. */
export function snapshotProfiles(addresses: string[]): Map<string, Profile> {
  const out = new Map<string, Profile>();
  for (const a of addresses) {
    const p = cachedProfile(a);
    if (p) out.set(key(a), p);
  }
  return out;
}

function zipOne(address: string, row: unknown[]): Profile {
  const s = (v: unknown) => (typeof v === "string" ? v : "");
  const n = (v: unknown) => (typeof v === "string" ? Number(v) || 0 : Number(v) || 0);
  return {
    address,
    name: s(row[0]),
    avatar: s(row[1]),
    bio: s(row[2]),
    xHandle: s(row[3]),
    website: s(row[4]),
    updatedAt: n(row[5]),
    edits: n(row[6]),
  };
}

/** One profile. Cheap enough to call per component thanks to the view cache. */
export async function fetchProfile(address: string, force = false): Promise<Profile | null> {
  if (!address) return null;
  const hit = cache.get(key(address));
  if (!force && hit && Date.now() - hit.at < TTL_MS) return hit.p;
  try {
    const row = await view<unknown[]>(profileFn("profile_of"), [address], TTL_MS, force);
    const p = Array.isArray(row) && row.length >= 7 ? zipOne(address, row) : null;
    // A wallet with no profile comes back as empty strings. A profile with only
    // a picture and no name yet is still a profile, so both fields decide.
    const value = p && (p.name || p.avatar) ? p : null;
    cache.set(key(address), { p: value, at: Date.now() });
    notify();
    return value;
  } catch {
    // Leave whatever was cached; a failed read must not erase a name.
    return hit?.p ?? null;
  }
}

/**
 * Many profiles in ONE call. Portion of a page at a time: the module reads each
 * address with `exists`, so the cost is linear in the number of rows, and a cap
 * keeps one page from asking for thousands.
 */
export const MAX_BATCH = 200;

export async function fetchProfiles(addresses: string[], force = false): Promise<boolean> {
  const wanted = Array.from(new Set(addresses.filter(Boolean).map((a) => a.trim())));
  if (!wanted.length) return true;
  const stale = force
    ? wanted
    : wanted.filter((a) => {
        const hit = cache.get(key(a));
        return !hit || Date.now() - hit.at >= TTL_MS;
      });
  if (!stale.length) return true;

  const batch = stale.slice(0, MAX_BATCH);
  try {
    const res = await fetch(`${FULLNODE_ENDPOINT}/view`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        function: profileFn("profiles_of"),
        type_arguments: [],
        arguments: [batch],
      }),
    });
    if (!res.ok) return false;
    const cols = (await res.json()) as unknown[][];
    if (!Array.isArray(cols) || cols.length < 5) return false;
    const at = Date.now();
    batch.forEach((address, i) => {
      const row = [cols[0]?.[i], cols[1]?.[i], cols[2]?.[i], cols[3]?.[i], cols[4]?.[i], "0", "0"];
      const p = zipOne(address, row);
      // Same rule as the single read: a picture without a name is a profile.
      cache.set(key(address), { p: p.name || p.avatar ? p : null, at });
    });
    notify();
    if (stale.length > MAX_BATCH) void fetchProfiles(stale.slice(MAX_BATCH), force);
    return true;
  } catch {
    return false;
  }
}

// ============================================================
// Hooks
// ============================================================

/** The profile of one address, refreshed in the background. */
export function useProfile(address: string): Profile | null {
  const [p, setP] = useState<Profile | null>(() => cachedProfile(address));
  useEffect(() => {
    if (!address) {
      setP(null);
      return;
    }
    let alive = true;
    setP(cachedProfile(address));
    const unsub = subscribeProfiles(() => {
      if (alive) setP(cachedProfile(address));
    });
    void fetchProfile(address);
    return () => {
      alive = false;
      unsub();
    };
  }, [address]);
  return p;
}

/** Profiles for a whole screenful of addresses, in one call. */
export function useProfiles(addresses: string[]): Map<string, Profile> {
  const joined = addresses.filter(Boolean).join(",");
  const [map, setMap] = useState<Map<string, Profile>>(() => snapshotProfiles(addresses));
  useEffect(() => {
    const list = joined ? joined.split(",") : [];
    if (!list.length) {
      setMap(new Map());
      return;
    }
    let alive = true;
    setMap(snapshotProfiles(list));
    const unsub = subscribeProfiles(() => {
      if (alive) setMap(snapshotProfiles(list));
    });
    void fetchProfiles(list);
    return () => {
      alive = false;
      unsub();
    };
    // `joined` stands in for the list itself: same members, same render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [joined]);
  return map;
}

/** Accepts only a preset id or an https URL, which is all the module stores. */
export function sanitizeAvatar(value: string): string {
  const v = (value || "").trim();
  if (!v) return "";
  if (presetColors(v)) return v;
  if (/^https:\/\//i.test(v)) return v.slice(0, PROFILE_MAX.avatar);
  // An uploaded picture: a data URI produced by the editor, already sized to fit
  // under the module's byte limit. Only raster formats are accepted, so the
  // string cannot smuggle an SVG with script in it.
  if (/^data:image\/(webp|jpeg|png);base64,[a-z0-9+/=]+$/i.test(v) && byteLength(v) <= PROFILE_MAX.avatar) {
    return v;
  }
  return "";
}
