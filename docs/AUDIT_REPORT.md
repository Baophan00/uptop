> **LỖI THỜI (2026-10-15):** viết trước khi chốt burn LP khi tốt nghiệp (bỏ `recall_from_thala`)
> và trước khi bỏ phí integrator 0,2%. Bản đúng để làm theo: `docs/MAINNET_RUNBOOK.md`.

# Uptop — audit, fee implementation and validation report

Date: 2026-10-11. Network: Aptos **testnet only** (`chain_id` 2). Nothing was
published and nothing was deployed; the live package is unchanged.

> **Historical record.** This file describes the state at the time of the audit.
> Since then the fee model was republished at a new address, the frontend was
> repointed, and graduation was implemented: a sold-out curve now opens a
> constant-product pool inside the contract and trading continues. Wherever this
> file says migration is not implemented or that buys simply stop at the
> threshold, read that as the audit's finding at the time. The current state is in
> `VERIFICATION.md` and `DEX_MIGRATION_OPTIONS.md`.

Labels used throughout:

- **VERIFIED IN CODE** — read in the source that is being changed
- **VERIFIED ON-CHAIN** — read back from Aptos testnet over the fullnode
- **FRONTEND ONLY** — display logic, no contract effect
- **UNVERIFIED** — asserted by nobody with evidence yet
- **NOT IMPLEMENTED** — absent

---

## 1. Baseline, captured before any change

| Check | Baseline | Now |
|---|---|---|
| `aptos move compile` (contract/) | PASS | PASS |
| `aptos move test` (contract/) | **29 tests, 22 pass, 7 fail** | **35 tests, 35 pass, 0 fail** |
| `npm run build` (frontend/) | PASS | PASS |
| Live module bytecode | `83d5d9d9…`, 15,442 B | unchanged (nothing published) |

**VERIFIED IN CODE / ON-CHAIN** which source is live: `contract/sources/launchpad.move`
(1,932 lines) is the deployed revision. Its production build hashed to
`83d5d9d96ba1fd40defa34eb98914282fb4e16b9b6a50558a54735159fc32d3e`, byte-identical
to the on-chain module at `0xe18a0477…::launchpad`, whose ABI contains no
`test_*` function. The root `sources/` tree (11 files, incl. a different linear
curve in `launchpad_v2.move`) is **stale and not deployed**.

⚠️ Trap found and documented: `aptos move test` rewrites
`contract/build/…/launchpad.mv` with a **test-mode** build (it includes
`#[test_only]` code), so the artifact hash stops matching the chain. Compare
hashes against a fresh `aptos move compile` only.

⚠️ **The project has no Git.** `git rev-parse --show-toplevel` resolves to
`/Users/baophan`. There is no rollback, so every file was backed up before
editing: `~/.cache/uptop-backup-20261011-132029/`.

Deployment identity — **VERIFIED ON-CHAIN**: package `memelaunchpad`,
`upgrade_policy` `compatible` (1), `upgrade_number` 5, modules `launchpad` +
`onchain_chat`, resources `Launchpad`, `Vault`, `FeeTreasury`, `IndexStore`.
Vault `0x7d7d36447e727c1effb3c5b38b0989d899ceb8142a1e73a54696fdb36348b8b6`.

## 2. Every modified file and why

| File | Change |
|---|---|
| `contract/sources/launchpad.move` | 125 lines changed: launch fee, fee constants, declining anti-snipe tiers, 3 new views, 1 new event |
| `contract/tests/launchpad_test.move` | 278 lines changed: 7 failing tests repaired, 6 new tests, APT funding harness |
| `frontend/src/lib/config.ts` | real fee constants, anti-snipe schedule, launch-fee constants, helpers |
| `frontend/src/lib/launchpad.ts` | every write refuses to sign on the wrong network |
| `frontend/src/lib/aptos.tsx` | `isExpectedNetwork()` exported; warning kept, block added |
| `frontend/src/lib/data.ts` | `fetchSelloutQuote()` reading `sellout_quote_for(token)`; `effectiveBuyFeeBps` corrected from 700/200 to `100 + antiSnipeBps(age)`; `creatorFeeBps` 100 → 50 |
| `frontend/src/app/create/page.tsx` | cost breakdown before signing: launch fee on its own line, separate network gas, separate optional opening buy |
| `frontend/src/app/token/page.tsx` | true fee copy, "Buy fee while new" 6/4/2/1%, per-coin sell-out figure, no DEX claim |
| `frontend/src/app/page.tsx`, `migrated/page.tsx`, `stats/page.tsx`, `dashboard/page.tsx` | 1,000 APT and DEX-migration claims removed; 1% copy → 0.5% |
| `frontend/src/components/Footer.tsx` | hardcoded `$0.001 avg fee` removed |
| `docs/TOKENOMICS.md`, `docs/LAUNCH_MODEL.md` | rewritten for the new fee model and the real package address |
| `docs/AUDIT_BASELINE.md`, `docs/PRIVILEGE_AND_GOVERNANCE.md` | new: baseline evidence, privileged-surface analysis |

Not touched: `frontend/out/` by hand (the build rewrites it), the deployed
package, the treasury address.

## 3. Launch fee — exact implementation

**0.5 APT per successful token creation.**

```move
const LAUNCH_FEE_OCTAS: u64 = 50_000_000;      // 0.5 APT
const TREASURY: address = @memelaunchpad;      // 0xe18a0477…b316909a2

fun charge_launch_fee(creator: &signer) {
    coin::transfer<AptosCoin>(creator, TREASURY, LAUNCH_FEE_OCTAS);
    event::emit(LaunchFeePaid { creator: signer::address_of(creator),
                                treasury: TREASURY, amount: LAUNCH_FEE_OCTAS,
                                timestamp: timestamp::now_seconds() });
}
```

Called once inside `create_coin`, after the cheap validation and **before any coin
state exists**. Properties, each with its evidence:

| Requirement | Status | Evidence |
|---|---|---|
| Collected on-chain in the same atomic transaction | **VERIFIED IN CODE** | `charge_launch_fee` is called inline in `create_coin`; one signature, one transaction |
| Sent to the verified treasury | **VERIFIED IN CODE** | `TREASURY = @memelaunchpad`, the same account `withdraw_protocol_fees` pays to |
| Creation aborts → fee reverts | **VERIFIED IN CODE** | single `coin::transfer`; a Move abort reverts the whole transaction |
| Never collected twice | **VERIFIED IN CODE + test** | one call site; `test_launch_fee_is_charged_once_per_creation_and_reaches_the_treasury` asserts exactly +0.5 APT for one coin and +1.0 APT for two |
| Never mixed with curve / creator / trade fees / dev buy | **VERIFIED IN CODE + test** | straight transfer to the treasury, not the vault and not `FeeTreasury`; `test_launch_fee_is_not_mixed_with_the_dev_buy` asserts `quote_raised == 0` for a plain create and only the dev buy's net when one is passed |
| Insufficient APT handled safely | **VERIFIED IN CODE + test** | `test_launch_fee_rejects_a_creator_who_cannot_pay` expects abort `0x10006` in `aptos_framework::coin` |
| Shown separately from gas and dev buy | **FRONTEND ONLY** | create page "What you pay": launch fee, network gas, optional opening buy on separate lines |
| Frontend estimate matches the contract | **FRONTEND ONLY** | `LAUNCH_FEE_APT = 0.5` mirrors `LAUNCH_FEE_OCTAS = 50_000_000`; the fee is **not** a `create_coin` argument, so nothing is passed for it |
| Duplicate collection | **VERIFIED IN CODE** | no code path charges it twice |
| Documented | **VERIFIED IN CODE** | `docs/TOKENOMICS.md`, `docs/LAUNCH_MODEL.md` |

**Asset API choice — deliberately the legacy `0x1::coin` path.** VERIFIED: APT's
`CoinStore` is live on this chain for every account probed
(`0x1::coin::is_account_registered<AptosCoin>` → true, and `coin::balance`
agrees with the fungible-asset balance to the octa on three accounts, including
the treasury). The module itself already reads it in `wallet_page`. It is also the
only APT path a unit test can fund, because the APT fungible-asset metadata at
`@0xa` is created by genesis and a unit-test VM runs none.

**Residual risk, stated:** a creator whose wallet somehow holds APT only through
the fungible-asset store, with no `CoinStore`, would fail the transfer. No such
account was found on testnet, and account creation registers APT for both paths.

## 4. Buy and sell fees — exact formulas

Numbers are bps of the amount charged, on the **gross**.

| | Formula (Move) | Base | Recipients |
|---|---|---|---|
| Buy | `fee = quote_amount * (TRADE_FEE_BPS + anti_snipe_bps(curve)) / 10000`; `net = quote_amount - fee`; curve credited `net` | 1% (+ surcharge) | 0.5% platform, 0.5% the coin's destination |
| Sell | `fee = gross * TRADE_FEE_BPS / 10000`; `net = gross - fee` | 1% | 0.5% platform, 0.5% the coin's destination |

- **Gross**, not net, on both sides. **VERIFIED IN CODE.**
- Split: `split_fee(fee)` → `platform = fee * 50 / 100` (floored), `coin = fee - platform` (so the halves always sum exactly to the fee; dust never lost). **VERIFIED IN CODE**, and `fee_split()` returns `(5000, 5000)` as proportions. **VERIFIED ON-CHAIN** for the previous constants; the new values are **VERIFIED IN CODE** only until published.
- Recipients: platform → `FeeTreasury` per quote asset, withdrawn by `withdraw_protocol_fees` to `@memelaunchpad`; the coin's half → creator (`claim_creator_fees`), stakers (`claim_rewards`), or the coin's own buyback reserve (`execute_buyback`), fixed at creation by `mode`.
- Sells never carry the surcharge. **VERIFIED IN CODE + test.**
- Enforced by Move, not by the frontend. **VERIFIED IN CODE.**
- No other fee exists. **VERIFIED IN CODE.**

## 5. Anti-snipe schedule and boundary rules

| Coin age | Surcharge | Total buy fee | Sell fee |
|---|---|---|---|
| 0 s | +5% | 6% | 1% |
| 1 s | +3% | 4% | 1% |
| 2 s | +1% | 2% | 1% |
| 3 s and later | +0% | 1% | 1% |

```move
#[view] public fun anti_snipe_bps_for(age_secs: u64): u64 {
    if (age_secs == 0) { ANTI_SNIPE_T1_BPS }        // 500
    else if (age_secs == 1) { ANTI_SNIPE_T2_BPS }   // 300
    else if (age_secs == 2) { ANTI_SNIPE_T3_BPS }   // 100
    else { 0 }
}
fun anti_snipe_bps(curve: &CurveState): u64 {
    anti_snipe_bps_for(timestamp::now_seconds() - curve.created_at)
}
```

- Timestamp source: `timestamp::now_seconds()`, a trusted on-chain value; the
  coin's own `created_at`, written in `create_coin`. **No caller-supplied input
  reaches the fee.** **VERIFIED IN CODE.**
- Resolution: `now_seconds()` returns whole seconds, so a boundary finer than one
  second cannot be expressed. The tiers are therefore defined on the integer age,
  which makes every boundary deterministic: age 0 is the first second, age 1 the
  second, age 2 the third, and 3 or more is free. **VERIFIED IN CODE.**
- Applied exactly once per buy (a single `fee` computation), never on a sell.
  **VERIFIED IN CODE.**
- Tests: the pure schedule at all four boundaries (`test_anti_snipe_schedule_and_boundaries`),
  the live path tier by tier through `buy_estimate` with the clock advanced
  (`test_anti_snipe_tiers_are_applied_by_the_quote_the_wallet_signs`), and a real
  buy at age 0 paying 6% with the half-split accrued
  (`test_real_buy_at_age_zero_pays_the_surcharge_and_splits_it`). **All pass.**
- The frontend shows the applicable fee but is not the source of truth: the quote
  comes from the chain (`buy_estimate`). **FRONTEND ONLY for display.**
- **Honest limit:** this raises the cost of the very first buys. It does not
  prevent bots, Sybil wallets, or front-running.
- No creator-configurable tax and no hidden surcharge exists. **VERIFIED IN CODE.**

## 6. Graduation — formula and status

Unchanged by this work, and **NOT IMPLEMENTED as a migration**:

- The curve sells `CURVE_TOKENS` = 800,000,000 (80% of a 1e15 supply). When
  `tokens_sold >= CURVE_TOKENS`, `complete_curve` sets `migrated = true` and mints
  the withheld `POOL_TOKENS` = 200,000,000 into the vault. Buys then abort with
  `E_ALREADY_MIGRATED`; **sells stay open** so no holder can be stranded.
- The quote needed to sell a curve out is
  `sellout_quote(decimals) = virtual_quote_for(decimals) * CURVE_TOKENS / (VIRTUAL_TOKEN_INIT - CURVE_TOKENS)`
  with `virtual_quote_for(d) = 13,300 * 10^d`. For APT (8 dp) that is
  `3,897,435,897,435` octas ≈ **38,974.36 APT**. **VERIFIED ON-CHAIN** as
  `migration_threshold()`.
- **No DEX migration exists.** The raised quote and the pool allocation stay in the
  vault; no pool is created. The legacy `dex_migration` module lives only in the
  retired package `0x33a9a6…` and is never called. `lib/venues.ts` is dead code.
  **NOT IMPLEMENTED**, and it is a mainnet blocker.
- New view `sellout_quote_for(token)` returns the figure in each coin's own quote
  asset, replacing the APT-only legacy view. **VERIFIED IN CODE**; it does not
  exist on chain until the package is published, and the frontend degrades to
  generic copy when the read fails. **FRONTEND ONLY fallback.**

## 7. APT and USDC support

- **VERIFIED IN CODE**: one code path for every quote asset
  (`primary_fungible_store`), with the quote's own decimals used for the curve,
  the graduation figure and the display. The fee model is asset-independent.
- The launch fee is always **APT** (0.5), whatever the coin is quoted in.
- **VERIFIED ON-CHAIN**: 0 of the 6 live coins are FA-quoted; all are APT
  (`quote = 1`, meta `0xa`). The FA/USDC path is therefore **UNVERIFIED** on the
  live package, not disproven.
- No USDC-quoted coin was created during this work, so no claim is made about the
  FA path beyond the code and the previously recorded tUSDC run on the retired
  package.

## 8. The seven previously failing tests

All seven are repaired and pass; none were deleted or weakened.

| Test | Cause | Fix |
|---|---|---|
| `test_index_records_buy_and_sell` | called `init_index` as `@aptos_framework` | signs as `@memelaunchpad` |
| `test_full_exit_drops_the_holder` | same | same |
| `test_buy_back_after_full_exit_is_listed_once` | same | same |
| `test_trade_log_wraps_in_chronological_order` | same | same |
| `test_index_views_are_safe_without_store_or_coin` | same (2 call sites) | same |
| `test_coin_page_is_safe_for_unknown_address` | same | same |
| `test_coin_page_matches_the_individual_views` | same | same |

Root cause: `init_index` asserts `signer::address_of(admin) == @memelaunchpad`, while
the tests passed `boot()`, which signs as `@aptos_framework`. The tests were
calling an admin function with the wrong signer. `boot()` is still called, because
the index stamps rows with `timestamp::now_seconds()` and the framework clock has
to be started.

Six tests were added: three for the launch fee, three for the anti-snipe schedule.
Total now 35, all passing.

## 9. Security, privileges and remaining blockers

Full analysis in `docs/PRIVILEGE_AND_GOVERNANCE.md`.

- **Trading funds are safe from the admin.** The vault is reachable only through
  `pull_quote`, `push_quote` and `complete_curve`. **VERIFIED IN CODE.**
- **Privileged entry points are two:** `withdraw_protocol_fees` (asserts
  `@memelaunchpad`, pays only the accrued platform fee for one asset) and
  `init_index` (asserts `@memelaunchpad`, creates a store, idempotent, already
  done). **VERIFIED IN CODE / ON-CHAIN.**
- **No setter for fee, destination, curve, supply, treasury or recipients.** All
  are constants or written once at creation. **VERIFIED IN CODE.**
- **`execute_buyback` is permissionless but cannot steal:** it asserts the coin's
  mode is `MODE_BUYBACK` and spends only that coin's own reserve.
- **No public mint.** `MintRef`/`BurnRef` live inside the coin record.
- **Rounding** is conservative (ceil on the divisor) and `test_roundtrip_cannot_extract_value` holds.
- **Upgrade authority is the real centralisation:** policy `compatible`, normal
  account, single key. **VERIFIED ON-CHAIN.** Recommendation: multisig or timelock
  before mainnet. **Do not renounce now** — with no migration and recovery plan,
  renouncing removes the ability to fix anything and is irreversible.
- **Blockers:** no DEX migration; staking implemented but not surfaced in the UI
  (a Holders-mode coin's 0.5% is diverted to the platform while nobody can stake);
  no audit; testnet only.

## 10. Testnet deployment and transaction evidence

**None for this change set.** Nothing was published and nothing was deployed, on
purpose: publishing needs the owner's key and explicit approval.

- Deployed package, unchanged: `0xe18a0477…b316909a2`, `upgrade_number` 5,
  `83d5d9d9…`, 15,442 bytes. **VERIFIED ON-CHAIN.**
- Local build of the modified source: 15,896 bytes,
  `6ea21ed8e5c0c763945acca35a36f3c4baa9e7016e1c91ab4c9ce54fc4aeace9`.
  **VERIFIED locally.** It is well under the 60,000-byte package limit.
- Publishing is an in-place `compatible` upgrade: same address, same 6 coins, same
  balances, no migration. **UNVERIFIED** until it is actually published.
- **Deployment order matters:** the frontend now displays the new 1% / 0.5% model
  and reads `sellout_quote_for`. Deployed before the contract, the site would
  advertise fees the live chain does not charge. Publish first, then deploy.

## 11. Prioritised mainnet-readiness checklist

**P0 — before any mainnet work**
1. Owner approves the three open decisions (treasury address, the 0.5/0.5 split of
   the 1%, and that graduation stays a sell-out with no DEX migration).
2. Publish the package (owner's key, `upgrade_number` 5 → 6), then deploy the
   frontend, then run one live create/buy/sell/claim to confirm the new fees and
   the 0.5 APT launch fee end to end.
3. Surface staking (stake / unstake / claim) or remove Holders mode from the
   creator picker, so no coin has a fee path that pays the platform by accident.

**P1 — before opening to real users**
4. Decide graduation: build a FA-compatible DEX migration, or state everywhere
   that buying closes and selling stays open and that there is no migration.
5. Exercise the FA/USDC path end to end on the live package (create, buy, sell,
   claim, and the per-asset vault accounting).
6. Make the slippage floor mandatory in the app path; stop falling back to the
   unbounded `buy`/`sell`.
7. Move the module account behind a multisig or a timelock, and disclose
   upgradeability in the interface meanwhile.

**P2 — hardening**
8. Independent audit of the package before mainnet funds.
9. Retire the stale `sources/` tree and the dead `lib/venues.ts`; point
   `docs/IMPLEMENTATION_STATUS.md` at the live package.
10. Put the project under version control (it currently has none).

## 12. Decisions awaiting the owner

1. **Treasury** = the module account `0xe18a0477…` — confirm, since the launch fee
   is real money. Not changed silently.
2. **Split of the 1%**: kept at the existing 50/50 intent → 0.5% platform, 0.5%
   coin. This **halves** creator revenue versus today's 1% (and the platform's).
   Confirm, or choose another split.
3. **Graduation**: left as a sell-out with no DEX migration, because no testnet
   venue accepts a fungible asset as a pair and an untestable migration is worse
   than an honest gap.
