#!/usr/bin/env bash
#
# Deploy the static export to Surge without breaking tabs that are already open.
#
# Surge replaces the whole deployment on every upload, so files the previous
# build produced (its content-named chunks and stylesheets) disappear. A browser
# sitting on the previous HTML then asks for files that no longer exist, gets
# 404s, and the page loses its wallet or its router: clicks stop navigating.
#
# This keeps a copy of every build's /_next assets outside the repo and merges
# them into the new export before uploading. Names are content-derived, so two
# builds only share a name when they share contents; cp -n means the new build
# always wins and older files are only added, never substituted.

set -euo pipefail

# Resolve this script's own directory BEFORE changing the working directory.
# Step 6 shells out to check_deploy.sh with the same "$(dirname "$0")" trick, and
# once the cwd is frontend/ that relative path no longer resolves
# ("frontend/scripts/check_deploy.sh: No such file or directory"), which silently
# skipped the check that is supposed to prove the build landed.
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR/.."                     # frontend/

KEEP="${HOME}/.cache/uptop-deploy-keep"
SURGE="${HOME}/.npm-global/bin/surge"
# Domain is the first argument; uptop.fun is the public one. The legacy
# uptop.surge.sh still answers its last upload, so pass it explicitly to
# refresh it: `bash scripts/deploy.sh uptop.surge.sh`.
DOMAIN="${1:-uptop.fun}"

if [ ! -d out ]; then
  echo "chua co out/ — chay: npm run build" >&2
  exit 1
fi

mkdir -p "$KEEP/_next"

# 1. Carry forward assets from earlier builds. -n: never clobber this build.
if [ -d "$KEEP/_next/static" ]; then
  cp -Rn "$KEEP/_next/static" out/_next/ 2>/dev/null || true
  echo "giu lai: $(find "$KEEP/_next/static" -type f | wc -l | tr -d ' ') file tu cac ban truoc"
fi

# 2. Remember this build's assets for the next run.
cp -R out/_next/static/. "$KEEP/_next/static/" 2>/dev/null || true

# 3. Keep the cache bounded: drop assets untouched for 30 days.
find "$KEEP/_next/static" -type f -mtime +30 -delete 2>/dev/null || true

# 4. Upload in two passes, so the new pages only go live after the files they
#    ask for are already there.
#
#    Measured 2026-10-12 on uptop.fun: a single upload publishes the HTML while
#    the largest chunk (the wallet stack, 1.1 MB) is still going up. A visitor in
#    that window requests a chunk that is not there yet, gets a 404 — and the
#    browser CACHES that 404, so the same tab keeps failing after the file has
#    landed, on desktop and on mobile. That is the "This page couldn't load /
#    Reload to try again" screen, and it is not intermittent: it is this window.
#
#    Pass 1 uploads the new /_next assets together with the PREVIOUS build's
#    pages, which the visitors are already running and whose chunks are all still
#    present. Pass 2 swaps the pages for the new ones. Nothing in between
#    references a file that does not exist.
PAGES="$KEEP/pages"
FIRSTPASS="$KEEP/first-pass"

if [ -f "$PAGES/index.html" ]; then
  rm -rf "$FIRSTPASS"
  mkdir -p "$FIRSTPASS"
  rsync -a out/ "$FIRSTPASS"/
  find "$FIRSTPASS" -type f ! -path "$FIRSTPASS/_next/*" -delete
  rsync -a "$PAGES"/ "$FIRSTPASS"/
  printf '%s\n' "$DOMAIN" > "$FIRSTPASS/CNAME"
  echo "pass 1/2: day asset moi, giu nguyen trang cu"
  "$SURGE" "$FIRSTPASS" "$DOMAIN" > /dev/null
fi

# 5. Remember this build's pages for the next run, then publish them.
rm -rf "$PAGES"
mkdir -p "$PAGES"
rsync -a --exclude '_next' out/ "$PAGES"/
printf '%s\n' "$DOMAIN" > out/CNAME
echo "pass 2/2: day trang moi"
"$SURGE" out "$DOMAIN"

# 6. Prove the whole build is actually there before calling it live.
#
#    Surge uploads the files of a build in parallel, so the HTML becomes
#    reachable while the largest chunk (the wallet stack, over a megabyte) is
#    still going up. A visitor who arrives in that window asks for a file that is
#    not there yet, gets a 404, and the client-side router dies into
#    "This page couldn't load" — on desktop and on mobile alike, which is exactly
#    how it was reported. The app now retries a failed chunk itself; this is the
#    other half, and it is the reason a deploy can now fail loudly instead of
#    publishing a broken page.
find out/_next -type f | sed 's|^out||' > "$KEEP/.manifest"
bash "$SCRIPT_DIR/check_deploy.sh" "$DOMAIN" "$KEEP/.manifest"
