# Profile

A wallet can publish a public profile: a display name, an avatar, a bio, an X
handle and a website. It is stored **on chain**, in the `profile` module of the
same package as the launchpad, so every page that shows an address can show a
name instead, and only the wallet that owns the profile can change it.

## Where it lives

| | |
|---|---|
| Module | `0x49059c6b…::profile` |
| Package | `memelaunchpad`, upgrade_number 3 |
| Published | tx `0x01d5d0fec62bf287dc63bafb0aca3191f1ab00d853d680841e04a11a4219df09` |
| Source | `contract/sources/profile.move` |
| Tests | `contract/tests/profile_test.move` (14 tests, part of the 62/62 passing) |

The module was added to the existing package as a compatible upgrade. The
`launchpad` and `onchain_chat` bytecode is unchanged: the upgrade was verified by
comparing each module's SHA-256 against the on-chain copy before publishing.

## Shape

`Profile` is stored at the **owner's own address**. That is what makes a name
mean "this wallet said so": writing it needs that account's signature, and there
is no admin path and no function that writes to someone else's address.

```move
set_profile(account, name, avatar, bio, x_handle, website)
clear_profile(account)

#[view] profile_of(who: address) -> (String, String, String, String, String, u64, u64)
#[view] profiles_of(who: vector<address>) -> (vector<String> x5)
#[view] has_profile(who: address) -> bool
```

Limits are in **bytes**, because Move strings are bytes: name 48, avatar 200,
bio 240, handle 30, website 200. Every limit is checked *before* the first
write, so a rejected edit leaves the stored profile untouched. An empty name is
rejected.

`profiles_of` exists for pages: a holder or trade list is up to a hundred rows,
and one view per row would be a hundred calls. The five vectors come back
index-aligned with the input, empty strings where an address has no profile.

## Reading it from the site

`frontend/src/lib/profile.ts`:

- `fetchProfile(address)` — one profile, through the shared 30 s view cache.
- `fetchProfiles(addresses)` — the batch. Deduped, capped at 200 rows per call.
- `useProfile(address)` / `useProfiles(addresses)` — hooks over those, with a
  module-level 60 s cache and a subscription so every component that shows the
  same wallet updates together.
- `components/Identity.tsx` renders one wallet the same way everywhere.

Wired in: the profile panel (your own), the sidebar's connected button, the coin
page (creator, traders, holders, chat senders), the dashboard and the top
creators board on `/stats`.

## What the form offers

A display name and an avatar upload, nothing else. A bio, an X handle and a
website are still fields of the stored struct (the module was not changed), but
the form no longer collects them, so a save writes them empty.

## Avatars

An upload made in this browser is stored in `localStorage` under
`uptop_avatar_<address>`, capped at 400 KB, and is *only* shown to the person who
uploaded it. Everyone else sees a pattern drawn from the address. There is no
public avatar picker: showing one image to everybody needs somewhere to host it
(object storage or a backend) or an on-chain copy, which would cost real bytes.

`Identity.tsx` still renders a preset id or an https URL if a profile carries
one from an earlier revision, and falls back to the address pattern otherwise.

## What is NOT possible, and why

- **X is not connected at all.** A handle would have to be self-declared, and
  real verification needs either an X API credential held server-side (OAuth) or
  a worker that reads a proof tweet. This site is a static export with no server,
  so the field was dropped rather than shipped as an unverifiable claim.
- **No avatar for everyone.** That needs object storage or a backend. An upload
  is private to the browser that made it, by design.
- **No profile history.** Each write replaces the previous one; `edits` counts
  them and the `ProfileUpdated` event carries the new name and avatar, so an
  indexer could reconstruct history later if one is ever added.
