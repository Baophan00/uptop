#!/usr/bin/env bash
#
# Prove that every asset of the build is actually live before the deployment is
# called done.
#
# Why this exists: Surge uploads the files of a build in parallel, so the HTML
# becomes reachable while the largest chunk (the wallet stack, over a megabyte)
# is still going up. A visitor who arrives inside that window asks for a file
# that is not there yet, the client-side router cannot load, and the built-in
# error boundary renders "This page couldn't load" — on desktop and mobile
# alike. The app now retries a failed chunk by itself; this is the other half:
# never report a deployment as finished while it is still incomplete.
#
# Usage: check_deploy.sh <domain> <manifest-file> [attempts] [concurrency]
#   manifest: one path per line, relative to the site root (e.g. /_next/...)

set -uo pipefail

DOMAIN="${1:?usage: check_deploy.sh <domain> <manifest> [attempts] [concurrency]}"
MANIFEST="${2:?manifest file with one path per line}"
ATTEMPTS="${3:-3}"
CONCURRENCY="${4:-8}"

RESOLVE=""
case "$DOMAIN" in
  *.surge.sh) ;;
  *)
    IP=$(dig +short "$DOMAIN" A 2>/dev/null | head -1)
    # A string rather than an array: bash 3.2, which is what macOS ships, treats
    # an empty array as unbound under `set -u` and aborts.
    [ -n "$IP" ] && RESOLVE="--resolve $DOMAIN:443:$IP"
    ;;
esac

MISSING="$(mktemp -t uptop-missing)"

round=1
while [ "$round" -le "$ATTEMPTS" ]; do
  : > "$MISSING"
  i=0
  while IFS= read -r path; do
    [ -z "$path" ] && continue
    (
      # shellcheck disable=SC2086
      code=$(curl -s -o /dev/null -w '%{http_code}' $RESOLVE \
        --retry 2 --retry-delay 1 --max-time 25 "https://$DOMAIN$path")
      [ "$code" = "200" ] || echo "$path $code" >> "$MISSING"
    ) &
    i=$((i + 1))
    [ $((i % CONCURRENCY)) -eq 0 ] && wait
  done < "$MANIFEST"
  wait

  count=$(wc -l < "$MISSING" | tr -d ' ')
  if [ "$count" = "0" ]; then
    total=$(wc -l < "$MANIFEST" | tr -d ' ')
    echo "✅ $total/$total file cua build deu tra 200 tren $DOMAIN"
    rm -f "$MISSING"
    exit 0
  fi
  echo "  vong $round/$ATTEMPTS: $count file chua tra 200, cho 5s"
  round=$((round + 1))
  [ "$round" -le "$ATTEMPTS" ] && sleep 5
done

count=$(wc -l < "$MISSING" | tr -d ' ')
total=$(wc -l < "$MANIFEST" | tr -d ' ')
echo "❌ CHUA LEN HET tren $DOMAIN: $count/$total file khong tra 200"
head -20 "$MISSING"
echo "   => chua duoc coi la live, deploy lai."
rm -f "$MISSING"
exit 1
