#!/bin/bash
# Deploy Aptos Meme Launchpad contracts to testnet/mainnet

set -e

NETWORK=${1:-testnet}
PROFILE=${2:-uptop2}

# `aptos move compile` and `aptos move test` (CLI 7.10) take --named-addresses,
# not --profile, so the package address is resolved from the profile's account
# and all three commands below work off the same one. Without this the test
# step dies with "Unresolved addresses found: [memelaunchpad]".
ADDR=$(aptos config show-profiles --profile "$PROFILE" 2>/dev/null \
  | sed -n 's/.*"account": "\([0-9a-fA-F]*\)".*/\1/p' | head -1)
if [ -z "$ADDR" ]; then
  echo "khong doc duoc account tu profile '$PROFILE' — xem: aptos config show-profiles" >&2
  exit 1
fi

echo "🚀 Deploying Aptos Meme Launchpad to $NETWORK (profile $PROFILE, address 0x$ADDR)..."

# Compile
echo "📦 Compiling Move contracts..."
aptos move compile --named-addresses memelaunchpad=0x$ADDR

# Run tests
echo "🧪 Running tests..."
aptos move test --named-addresses memelaunchpad=0x$ADDR

# Publish
echo "📤 Publishing contracts..."
aptos move publish --profile $PROFILE

echo "✅ Deployment complete!"
echo ""
echo "Next steps:"
echo "1. Update CONTRACT_ADDRESS in frontend/src/lib/config.ts"
echo "2. cd frontend && npm run build && bash scripts/deploy.sh"
