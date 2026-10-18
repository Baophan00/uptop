> **LỖI THỜI (2026-10-15):** viết trước khi chốt burn LP khi tốt nghiệp (bỏ `recall_from_thala`)
> và trước khi bỏ phí integrator 0,2%. Bản đúng để làm theo: `docs/MAINNET_RUNBOOK.md`.

# Lumo — graduation and migration research

Status: research, verified against live chains on 2026-10-10. Nothing here is
wired up yet.

## What Lumo's tokens actually are

Every Lumo coin is created with
`primary_fungible_store::create_primary_store_enabled_fungible_asset`, i.e. it
is a **Fungible Asset (FA)**, not a legacy `Coin`. That single fact decides
which venues can accept it, and it is the reason the plan below is not
"just call add_liquidity".

## Venue-by-venue, checked on-chain

### Liquidswap (Pontem) — mainnet only, and legacy-Coin only

Verified by reading the module ABI from the mainnet fullnode:

- Package `0x190d44266241744264b964a37b8f09863167a12d3e70cda39376cfb4e3561e12`
  (v0.4.4, described as immutable), 17 modules.
- LP resources live at resource account
  `0x05a97986a9d031c4567e15b797be516910cfcb4156312482efc6a19c0a30c948`.
- Entry points that matter:
  - `scripts_v2::register_pool_and_add_liquidity<X, Y, Curve>(&signer, u64, u64, u64, u64)`
  - `scripts_v2::add_liquidity<X, Y, Curve>(&signer, u64, u64, u64, u64)`
  - `scripts_v2::swap<X, Y, Curve>(&signer, u64, u64)`
  - Curves offered: `curves::Stable`, `curves::Uncorrelated`.
- **Blocker:** not one module in the package references `FungibleAsset`.
  `liquidity_pool` is built on legacy `Coin`. `router`, `router_v2` and
  `router_v3` are the same. Lumo's FA tokens therefore **cannot be pooled
  directly** — they would have to be wrapped into a `Coin` first, which puts a
  wrapper type in the pool instead of the token, and makes the pool's asset
  identity different from the FA every wallet and aggregator knows.
- **On testnet the package has 0 modules.** The address does not exist there.
  Their docs point at a separate testnet branch with different addresses.

### Panora — an aggregator, mainnet only

- Free. A public API key is published in their own docs; no signup needed.
- `POST https://api.panora.exchange/swap` returns a quote plus `txData` that can
  be handed straight to the wallet adapter.
- `integratorFee` (0–2%) plus `integratorFeeAddress`: the integrator earns a cut
  of the swap, settled in the same transaction. That is revenue for Lumo, not a
  cost.
- `GET https://api.panora.exchange/prices` returns real-time **USD** prices for
  Aptos tokens. This is the missing data source behind the empty chart.
- Requirements: attribution ("Powered by Panora"). Nothing else.
- **Testnet is rejected** — `chainId=2` returns `invalid chainId`. Mainnet only.
- Important: Panora routes to pools that already exist. It is the distribution
  layer *on top of* a venue, not a migration target itself.

### Cellana — not verified

Ve(3,3) DEX, in the Aptos Foundation launchpad directory, source at
`github.com/Cellana-Finance/v1-core`. Entry points per its MoveBit audit:
`add_liquidity_entry`, `add_liquidity_both_coins_entry`,
`add_liquidity_and_stake_entry`, `create_pool`. A testnet campaign ran, so a
testnet deployment existed at some point.

**Not verified:** the package address on either network, and whether its pools
take FA or Coin. Do not write an adapter until that is read off-chain.

### Hyperion — not verified

Hybrid orderbook/AMM, ~$18M daily volume, "super aggregator", light-swap SDK
mentioned on their site. **No public package address or contract interface was
found.** Integration is blocked on their documentation.

## What this means

1. **The migration target has to be a venue that accepts FA**, or the token has
   to be wrapped. Liquidswap — the obvious first choice — is a legacy-Coin
   venue, so it is the worst fit for an FA launchpad, not the best.
2. **Everything here is mainnet-only.** Liquidswap has no testnet deployment and
   Panora rejects testnet. There is nothing to build and test end-to-end on
   testnet today; the work lands at mainnet launch.
3. **Two of the four venues cannot be integrated yet** because their contract
   interfaces are not published in a form that can be verified.

## Plan

- Build a venue **adapter layer** in `frontend/src/lib/venues/`: one module per
  venue exposing `canGraduate`, `buildGraduationTx` and `describe`, plus a
  registry with a per-venue `enabled` flag (all false) and a `network` guard so
  a venue cannot fire on the wrong chain.
- Fill in Liquidswap and Panora first, since both are verified.
- Leave Cellana and Hyperion as registered-but-disabled stubs that throw a clear
  "interface not verified" error rather than pretending to work.
- Decide the FA-vs-Coin question before writing any Liquidswap graduation code.
