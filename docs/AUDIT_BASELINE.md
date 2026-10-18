# Uptop — Audit baseline (Phase 0)

Captured before any change. Every value below was read from the repository or from
Aptos testnet on 2026-10-11; commands are given so it can be repeated.

> **Historical record.** This is the "before" snapshot, taken before any edit. The
> package has since been republished at a new address and upgraded in place, the
> fee model changed, and graduation was implemented as an in-contract pool. Its
> statements about migration being absent are true of the moment it records, not of
> now. See `VERIFICATION.md` and `DEX_MIGRATION_OPTIONS.md` for the current state.

## 1. Environment

| Item | Value |
|---|---|
| Project root | `/Users/baophan/aptos-memelaunchpad` |
| Chain | Aptos **testnet**, `chain_id = 2`, ledger_version 19,067,931 at capture |
| Node used | `https://fullnode.testnet.aptoslabs.com/v1` |
| aptos CLI | 7.10.2 (`--profile` unsupported for `compile`) |
| Frontend | Next.js 16.4, React 19.3, Tailwind 4, TS 5 |
| `@aptos-labs/ts-sdk` | 1.39.0 |

## 2. Version control — none (important)

`git rev-parse --show-toplevel` → `/Users/baophan`. The project has **no `.git` of
its own**; every `git` command here operates on the home directory and its unrelated
2023 repo. `git status` lists hundreds of files that have nothing to do with Uptop.
**Consequence: there is no rollback for any edit.** Back up every file before
touching it.

## 3. Which source tree is deployed

Two source trees exist and only one is live:

| Path | Lines | Status |
|---|---|---|
| `contract/sources/launchpad.move` | 1,932 | **LIVE** — the deployed revision |
| `sources/launchpad.move` | 620 | stale |
| `sources/launchpad_v2.move` | 1,300 | stale (different, linear curve; a separate module) |

Proof (hash, not inference):

```
production build  contract/build/memelaunchpad/bytecode_modules/launchpad.mv
                  83d5d9d96ba1fd40defa34eb98914282fb4e16b9b6a50558a54735159fc32d3e
on-chain module   0xe18a…::launchpad
                  83d5d9d96ba1fd40defa34eb98914282fb4e16b9b6a50558a54735159fc32d3e   15,442 bytes
ABI test functions: []          ← no #[test_only] code in the published module
```

⚠️ **Trap found while establishing this baseline.** Running `aptos move test` rewrites
`contract/build/…/launchpad.mv` with a **test-mode** build (it includes the
`#[test_only]` functions), so the artifact hash changes and no longer matches the
chain. Re-run `aptos move compile` before comparing hashes. The mismatch seen
mid-audit (`36f8eb6c…`) was exactly this and is not a deployment problem.

## 4. Deployment identity

| Item | Value |
|---|---|
| Package | `memelaunchpad` |
| Module address (frontend `CONTRACT_ADDRESS`) | `0xe18a0477a59951b1b4d13c7ab855f9505caa1f4cd9e410342154190b316909a2` |
| Modules published | `launchpad`, `onchain_chat` |
| Upgrade policy | `compatible` (1) — **upgradeable**, not renounced |
| `upgrade_number` | 5 |
| Publish txs | `0x53b4d668…`, `0x4bcd9673…`, `0xc109bb76…`, `0x53295752…`, `0xf2b0d5fb…`, `0x16ead752…` (first 2026-10-10T10:49:06Z, last 2026-10-10T12:38:30Z) |
| `init_index` tx | `0x0685fd0c011956a84cbd1b2488797975686d36e86ed443d635cd57761a886f6b` |
| Live resources | `launchpad::{Launchpad, Vault, FeeTreasury, IndexStore}`, `onchain_chat::ChatRegistry` |
| Vault (resource account, seed `launchpad_v2_vault`) | `0x7d7d36447e727c1effb3c5b38b0989d899ceb8142a1e73a54696fdb36348b8b6` |
| Legacy package (NOT used by the site) | `0x33a9a693cb9ef6492ecfdde56b6503b03a2cc0bf9204c32b86747bb66ef07dbe`, 10 modules, `upgrade_number` 8 |

## 5. Contract surface (live ABI)

**Entry (12):** `create_coin`, `buy`, `buy_with_min`, `sell`, `sell_with_min`,
`stake`, `unstake`, `claim_rewards`, `claim_creator_fees`,
`withdraw_protocol_fees`, `execute_buyback`, `init_index`.

**View (27):** `coin_info`, `coin_curve`, `curve_params`, `coin_count`, `all_coins`,
`has_coin`, `coins_page`, `curves_page`, `coin_page`, `wallet_page`, `holders_page`,
`holder_count`, `recent_trades`, `position_info`, `migration_threshold`,
`protocol_fee`, `fee_bps`, `fee_model`, `fee_split`, `fee_parts`, `fee_destination`,
`min_quote_in`, `quote_price_estimate`, `buy_estimate`, `sell_estimate`,
`all_coin_info` (deprecated), `all_coin_curves` (deprecated).

**Parameters:** `MAX_SUPPLY` 1e15 (1B, 6 dp) · `CURVE_TOKENS` 800M (80%) ·
`POOL_TOKENS` 200M (20%) · `VIRTUAL_TOKEN_INIT` 1.073e15 ·
`VIRTUAL_QUOTE_PER_DECADE` 13,300 · `TRADE_FEE_BPS` 200 · `PLATFORM_FEE_BPS` 100 ·
`DESTINATION_FEE_BPS` 100 · `ANTI_SNIPE_FEE_BPS` 500 · `ANTI_SNIPE_DURATION_SECS` 10 ·
`TRADE_LOG_SIZE` 100 · `HOLDER_LOG_MAX` 200.

## 6. Frontend → contract call map

| Frontend | Function invoked |
|---|---|
| `lib/launchpad.ts` `createCoin` | `create_coin(name, symbol, icon, desc, site, tw, tg, quote, quote_meta, dev_buy, mode)` |
| `lib/launchpad.ts` `buy` / `buyWithMin` | `buy` / `buy_with_min` |
| `lib/launchpad.ts` `sell` / `sellWithMin` | `sell` / `sell_with_min` |
| `lib/launchpad.ts` `claimCreatorFees` | `claim_creator_fees` |
| `lib/launchpad.ts` `stake` / `unstake` / `claimRewards` | `stake` / `unstake` / `claim_rewards` — **defined but imported by no page** |
| `lib/launchpad.ts` `sendChatMessage` | `onchain_chat::send_message` |
| `app/token/page.tsx` trade path | `buy_with_min` / `sell_with_min` with a slippage floor derived from the on-chain estimate; falls back to unbounded `buy` / `sell` when no estimate is available |
| `lib/data.ts` reads | `coins_page`, `curves_page`, `coin_page`, `wallet_page`, `coin_curve`, `coin_info`, `curve_params`, `holders_page`, `holder_count`, `recent_trades`, `position_info`, `fee_destination`, `min_quote_in`, `all_coins` |

Deployed chunks (in `frontend/out/_next/static/chunks/`) contain the live address in
10 files and the legacy `0x33a9a6…` in **0** files.

## 7. Baselines before any change

| Check | Result |
|---|---|
| `aptos move compile` (contract/) | **PASS** |
| `aptos move test` (contract/) | **FAILED — 29 total, 22 passed, 7 failed** |
| `npm run build` (frontend/) | **PASS**, all routes prerendered as static |
| Live site | `https://uptop.fun` (also `https://uptop.surge.sh`) |

The 7 failing tests, all in `contract/tests/launchpad_test.move`:

`test_index_records_buy_and_sell`, `test_full_exit_drops_the_holder`,
`test_buy_back_after_full_exit_is_listed_once`,
`test_index_views_are_safe_without_store_or_coin`,
`test_trade_log_wraps_in_chronological_order`,
`test_coin_page_is_safe_for_unknown_address`,
`test_coin_page_matches_the_individual_views`.

All 7 fail at the same point: they call `init_index`, which asserts
`signer::address_of(admin) == @memelaunchpad` (`launchpad.move:420`), while the test
VM signs as a different address → `E_NOT_ADMIN (0x0b)`.

## 8. On-chain state snapshot

| Read | Value |
|---|---|
| `coin_count()` | 6 |
| `fee_model()` | `(200, 100, 100)` |
| `fee_bps()` | 200 |
| `fee_split()` | `(5000, 5000)` |
| `migration_threshold()` | `3,897,435,897,435` octas = **38,974.36 APT** |
| `protocol_fee(0xa)` | `85,330,271` octas = 0.853 APT |
| Vault APT balance | `1,180,618,033` octas = 11.806 APT |
| Vault USDC balance | 0 |
| Coins | UPTOP, Mascot, momo (KK), Friend, Kubo, DOGE — **all 6 APT-quoted** (`quote=1`, meta `0xa`); **0 FA-quoted** |
| Graduated | 0 of 6 (`migrated=false` everywhere); best raised 5.47 APT of the 38,974 needed |
| On-chain index | populated — e.g. Mascot: 2 holders, 3 recorded fills |

Measured gas on live transactions: `create_coin` 18,568–34,059 (0.0186–0.0341 APT);
buy/sell 506–15,166 (0.0005–0.0152 APT); rejected trade 75 units.

## 9. Known gaps carried into the work

1. Frontend states a **1,000 APT** graduation threshold and a DEX migration. Chain
   says **38,974.36 APT**; migration is **not implemented**.
2. Staking exists in the contract (fee mode 1) but **no page imports it**; a
   Holders-mode coin's 1% is diverted to the platform with no way to stake.
3. Test suite red (7/29).
4. FA/USDC quote path never exercised on this package.
5. `migration_threshold()` hardcodes 8 decimals.
6. `$0.001 avg fee` in the footer is a hardcoded string.
7. Package upgradeable by a single account; no audit; testnet only.
8. Stale trees/docs: `sources/`, `lib/venues.ts` (dead), `docs/TOKENOMICS.md` and
   `docs/IMPLEMENTATION_STATUS.md` still cite the legacy package `0x6f3d2cd5…`.
