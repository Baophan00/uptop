"use client";

import { useState } from "react";
import { formatAddress } from "@/lib/data";
import {
  addressHue,
  addressInitials,
  presetColors,
  type Profile,
} from "@/lib/profile";

/**
 * One wallet, rendered the same way everywhere it appears: the profile's avatar
 * and name when it has one, the address when it does not.
 *
 * A profile is a name and an image, nothing else. Everything here is read-only
 * and needs no wallet.
 */

interface AvatarProps {
  address: string;
  profile?: Profile | null;
  size?: number;
}

export function Avatar({ address, profile, size = 32 }: AvatarProps) {
  const [broken, setBroken] = useState(false);
  // An inline upload and an https URL are both stored with the profile, so both
  // are public. The data URI is what makes an uploaded picture show for every
  // visitor, not just its owner.
  const remote =
    profile?.avatar && /^(https:\/\/|data:image\/)/i.test(profile.avatar)
      ? profile.avatar
      : null;
  const src = remote;
  const preset = profile?.avatar ? presetColors(profile.avatar) : null;
  const hue = addressHue(address);
  const initials = (profile?.name?.trim()?.[0] ?? addressInitials(address)).toUpperCase();

  const base =
    "shrink-0 rounded-xl flex items-center justify-center font-mono font-bold text-white overflow-hidden";

  if (src && !broken) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={src}
        alt={profile?.name || formatAddress(address)}
        width={size}
        height={size}
        onError={() => setBroken(true)}
        className={`${base} object-cover`}
        style={{ width: size, height: size }}
      />
    );
  }

  // Fallback: static default avatar image (no on-chain avatar set)
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src="/avatar-default.jpg"
      alt={profile?.name || formatAddress(address)}
      width={size}
      height={size}
      className={`${base} object-cover`}
      style={{ width: size, height: size }}
    />
  );
}

interface IdentityProps {
  address: string;
  profile?: Profile | null;
  /** Avatar size in pixels. */
  size?: number;
  /** Show the shortened address under the name. */
  showAddress?: boolean;
  className?: string;
}

export default function Identity({
  address,
  profile,
  size = 32,
  showAddress = false,
  className = "",
}: IdentityProps) {
  const label = profile?.name || formatAddress(address);

  return (
    <span className={`inline-flex items-center gap-2 min-w-0 ${className}`}>
      <Avatar address={address} profile={profile} size={size} />
      <span className="min-w-0">
        <span className="block truncate text-[var(--text)]">{label}</span>
        {showAddress && (
          <span className="block truncate font-mono text-[10px] text-[var(--text-dim)]">
            {formatAddress(address)}
          </span>
        )}
      </span>
    </span>
  );
}
