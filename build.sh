#!/bin/bash
cd ~/aptos-memelaunchpad/frontend
rm -rf .next out
npx next build 2>&1
echo "BUILD_EXIT=$?"
ls -la out/ 2>/dev/null || echo "No out directory"
