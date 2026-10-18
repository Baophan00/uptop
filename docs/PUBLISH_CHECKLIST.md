# Publishing the new Uptop package

**Current state: published.** The package lives at
`0x49059c6b870a110318bf9ce58577c52bacba700127addf907076f7d9b812f320`, first published
2026-10-11 (`upgrade_number` 0), then upgraded **in place** to `upgrade_number` 2 for
the per-coin fee slider and for graduation (the in-contract pool). Nothing below has
been left half-done; it is kept as the recipe for the next publish.

**A note for next time:** a change that only rewrites function bodies, adds functions
or adds constants does **not** need a new address. Publish straight to the same one
and the coins, balances and fee models all survive, as they did here twice. A new
address is only forced by a change to an existing struct's layout or to an existing
function's signature, which the `compatible` policy refuses — and that is exactly
what the per-coin fee needed the first time.

Everything below is the original first-publish recipe.

## What is being published

| | |
|---|---|
| Package | `memelaunchpad` (modules `launchpad`, `onchain_chat`) |
| Artifact | 16,329 bytes, sha256 `5c5e4df527c3be53e2fa049280367c779bd47832b0d39666bb821f4f887c8262` |
| Local tests | **42 / 42 pass** |
| Target | a **new address** (a fresh normal account, so the package stays upgradeable) |
| Policy | `compatible` |
| Why a new address | the coin gained a `fee_bps` field, and the policy forbids changing an existing struct's layout. A new module cannot be published at the old address under the same name |

The deployment at `0xe18a0477…` is **not touched**. It keeps running the previous
revision with its six test coins, which is also the rollback: pointing the
frontend back at that address restores the old behaviour exactly.

## 1. Create and fund the new deployer (the owner does this)

Run these **inside `~/aptos-memelaunchpad/contract`**, not at the project root —
running `aptos init` at the root would replace `.aptos/config.yaml` and the
existing `uptopdev` key with it.

```bash
cd ~/aptos-memelaunchpad/contract
aptos init --profile uptop2 --network testnet --assume-yes
aptos account fund-with-faucet --profile uptop2 --amount 100000000
aptos account balance --profile uptop2
```

Send back the address it prints. The key stays on this machine, in
`contract/.aptos/config.yaml`, and is never copied or read.

## 2. Publish

```bash
cd ~/aptos-memelaunchpad/contract
aptos move publish \
  --named-addresses memelaunchpad=<NEW_ADDRESS> \
  --profile uptop2 \
  --included-artifacts none \
  --max-gas 200000 \
  --assume-yes
```

`--included-artifacts none` keeps the package under the 60,000-byte limit and is
what worked on the previous publish. No follow-up call is needed for the index:
`init_module` now creates it, along with the vault, the launchpad table and the
fee treasury.

## 3. Verify it landed (hash, not trust)

```bash
NODE=https://fullnode.testnet.aptoslabs.com/v1
NEW=<NEW_ADDRESS>
# the deployed bytecode must equal the local artifact
curl -s "$NODE/accounts/$NEW/module/launchpad" \
  | python3 -c "import sys,json,hashlib;d=json.load(sys.stdin);print(hashlib.sha256(bytes.fromhex(d['bytecode'][2:])).hexdigest())"
shasum -a 256 build/memelaunchpad/bytecode_modules/launchpad.mv
```

Then read the new surface, which needs no coin to exist yet:

```bash
for f in launch_fee treasury max_fee_bps coin_count; do
  curl -s "$NODE/view" -H 'Content-Type: application/json' \
    -d "{\"function\":\"$NEW::launchpad::$f\",\"type_arguments\":[],\"arguments\":[]}"; echo " <- $f";
done
```

Expected: `50000000`, the new address, `200`, `0`. Also confirm the resources
exist: `launchpad::{Launchpad, Vault, FeeTreasury, IndexStore}`.

## 4. Point the frontend at it, then deploy

1. Set `CONTRACT_ADDRESS` in `frontend/src/lib/config.ts` to the new address.
2. `cd frontend && npm run build`
3. `cd .. && bash frontend/scripts/deploy.sh` (publishes `out/` to `uptop.fun`; pass a domain to target another, e.g. `bash frontend/scripts/deploy.sh uptop.surge.sh`)

Order matters: the new frontend reads `fee_model(token)`, `max_fee_bps()` and the
new `coins_page`/`coin_page` shapes. Deployed before the package, it would query
an ABI that does not exist yet.

## 5. One live smoke test on testnet

Create a coin with a fee the old model could not express, then trade it and read
the books back:

- `create_coin` with `fee_bps = 150` (1.5%) and a small dev buy: the creator's
  balance drops by exactly 0.5 APT plus the dev buy, the treasury's APT rises by
  exactly 0.5 APT.
- `fee_model(token)` returns `(150, 30, 120)`.
- A buy after the launch window pays 1.5%: of a 10-unit trade, the platform
  accrues 0.3% and the destination 1.2%.
- A buy in the first second pays 6.5% total.
- For a Holders coin: stake, let someone trade, then `claim_rewards` pays out in
  the quote asset.
- For a Buyback coin: `fee_destination` shows the reserve; `execute_buyback`
  spends it and `tokens_sold` rises.

## What cannot be done yet

- **DEX migration.** Nothing moves liquidity to a pool when a curve sells out;
  buys stop and sells stay open. Unchanged by this revision and still the top
  mainnet blocker.
- **A fresh USDC-quoted coin on the new address** — the FA path is the same code
  as APT, but it has never been exercised on this revision.
