# Lumo — Security & Bug Register

Target: `memelaunchpad` package @ `0x6f3d2cd54e39df2eb71b845fe29610ea1d446efdb75f8971332ed9937b197069` (Testnet)

---

## The headline finding

The published contract **could not complete a single buy**.

`create_coin` built the token with `fungible_asset::add_fungibility`. The buy
path deposits through `primary_fungible_store::deposit`, which borrows the
`DeriveRefPod` struct — and only
`primary_fungible_store::create_primary_store_enabled_fungible_asset` installs
that struct. Every buy therefore aborted with
`ImmBorrowGlobal` inside `0x1::primary_fungible_store::deposit`.

Evidence: the on-chain `Launchpad.order` was empty — **zero coins had ever been
created**, on any attempt, since deployment. The live site rendered a working
looking UI over a contract that could not execute its core function.

This was found by broadcasting a real `create_coin` to Testnet, not by reading
code. Reading the source was not enough: it compiles, and the test suite of the
day asserted on arithmetic written inside the tests themselves.

---

## Register

Severity: **C** = funds/value at risk or core flow impossible, **H** = incorrect
economics or user-misleading, **M** = robustness, **L** = hygiene.

| ID | Sev | Where | Defect | Fix |
|---|---|---|---|---|
| L-15 | C | `buy_internal` vs `sell`/`claim_creator_fees` | buys transferred APT to `@memelaunchpad` while sells and claims paid **out of the vault resource account** — two different accounts, so the vault held 0 and **every real user's sell and every creator claim aborted** with `EINSUFFICIENT_BALANCE` | buys now credit the vault address; verified with a real second-account buy |
| L-14 | C | `sources/launchpad.move` `create_coin` | FA created with `add_fungibility` → no `DeriveRefPod` → **every buy/sell aborts** | use `primary_fungible_store::create_primary_store_enabled_fungible_asset` |
| L-01 | C | `buy_internal` / `apt_out_for_tokens` | buys priced at *spot*, sells refunded through the curve *integral* → round trip extracted `m·w²/2` from the curve; and `assert(gross <= apt_raised)` could revert a legitimate sell | new `tokens_out_for_apt` = exact integer inverse of `apt_out_for_tokens`; buys priced against `net` |
| L-01b | C | `apt_out_for_tokens` | `w*w/2` truncated independently on buy and sell sides → residual `slope * (w*w % 2)` leak per round trip | split as `half = w*w/2` and `w*w - half` so the two sides are exact inverses |
| L-02 | C | module | `protocol_fees` accrued with **no withdrawal function** — platform revenue permanently unrecoverable | added `withdraw_protocol_fees(admin)`, guarded by `@memelaunchpad` |
| L-03 | C | `CurveCompleted` / `sell` | crossing 1,000 APT set `migrated = true`, blocking buy *and sell*, while `dex_migration` is never invoked → graduated tokens bricked and the raised APT stranded | sells are no longer blocked by `migrated`; holders can always exit |
| L-04 | C | `create_coin` | `quote = QUOTE_USDC` accepted and stored, but `buy`/`sell` hardcode `AptosCoin` → a "USDC" market silently trades APT | `assert!(quote == QUOTE_APT)`; USDC rejected until implemented |
| L-06 | H | `buy_internal` / `sell` | `trader_count` written once as `0` and never incremented → UI showed a fabricated metric | incremented per trade; UI label must say **trades**, not traders |
| L-05 | H | economics | contract charges **1 %** with a creator split; `frontend/src/lib/config.ts` advertises **2 %** with four `FEE_MODES` (Buyback-Burn / Staking / Balanced / Custom). None of that routing exists in Move. `creator_fee_bps` may be `10000`, letting a creator take the entire fee and leaving the protocol with 0 | **unresolved — needs a product decision** |
| L-07 | H | UI | anti-snipe adds 500 bps for 300 s → real fee is **6 %** shortly after launch; never disclosed | disclose in the trade panel |
| L-09 | M | `coin_info` / `coin_curve` | `table::borrow` aborts for an unknown token, so one bad address can kill a page | added `has_coin(token): bool` view |
| L-10 | M | tests | `launchpad` — the money module — had **zero** meaningful tests; the 13 "passing" tests asserted on arithmetic re-implemented inside the test body and never called the contract | added 9 real tests against the module |
| L-08 | M | process | no version control: `git rev-parse --show-toplevel` from the project dir resolves to `$HOME`, whose `.git` points at an unrelated 2023 repo | init a repo here |
| L-11 | M | deps | `@aptos-labs/ts-sdk` pinned at `1.39.0`; current is `7.5.0` | upgrade |
| L-12 | L | frontend | `TradePanel.tsx` (unused by any page), `lib/contract.ts` and `ChatPanel.tsx` still target the legacy `token_factory` module | delete the legacy path |

---

## Verified state after the fixes

| Check | Result |
|---|---|
| `aptos move compile` | pass |
| `aptos move test` | **22 / 22 pass** (9 new tests call the real module) |
| Regression test for L-01 | fails on the old pricing, passes on the new — confirmed by observing the failure first |
| Publish #1 (L-01, L-01b, L-02, L-03, L-04, L-06, L-09) | `0xce3e575d…` — success, `upgrade_number` 0 → 1 |
| Publish #2 (L-14) | `0xa8341753…` — success |
| On-chain bytecode == local build | sha256 `67f8611d…` (after publish #1); verified by hash, not by assertion |
| Struct layouts after upgrade | unchanged — `Coin`(4), `CoinInfo`(11), `CurveState`(9), `Launchpad`(3), `Vault`(1); compatible upgrade preserved live state |
| FLOW A — `create_coin` with a 1 APT dev buy | `0xf554d6b8…` — **success** (previously aborted) |
| Publish #3 (L-15 vault routing) | `0x5961500d…` — success |
| FLOW B — **real second account** buys 1 APT | `0x3c59d9d8…` — success. Vault APT `0 → 100,000,000` octas = exactly the 1 APT paid in |
| FLOW C — that account sells 100 tokens | `0x801ac6f0…` — success. `tokens_sold` 344→244, `price` 444,000→344,000, `apt_raised` fell by the exact `gross` 39,400,000 |
| FLOW D — creator claims fees | `0x9f6ccfab…` (LUMO2) and `0x018989142…` (LUMOT) — success, `creator_fees → 0` |
| `withdraw_protocol_fees` (new) | `0x69282529…` — success, global `protocol_fees → 0` |
| **launchpad_v2** published (3-way fee + staker pool + multi-quote) | `0xe6fa994d…` — success. Verified `init_module` runs for a module added in a compatible upgrade: `Launchpad`, `FeeTreasury`, `Vault` all exist afterwards |
| FLOW — APT-quoted coin (LV2): buy, stake, buy, claim rewards, sell, creator claim, protocol withdraw | all success. `acc_per_share` `6,000,000,000` and pending `600,000` match the accumulator formula exactly |
| FLOW — FA-quoted coin (LU3, test FA): buy and sell | `0x842597e5…`, `0x817bc098…` — success |
| **FLOW — real Circle USDC-quoted coin (LUSDC)** | coin `0xae17d675…`, metadata `0x69091fba…` (Circle's canonical Aptos-testnet USDC, matched against Circle's docs). buy / sell / creator claim / protocol withdraw all success |
| Final reconciliation, APT coin | vault `115,351,400` == `quote_raised` `115,300,000` + pending reward `51,400` |
| Final reconciliation, tUSDC coin | vault `2,445,800` == `quote_raised` `2,120,000` + creator `162,900` + protocol `162,900` |
| Final reconciliation, **real USDC coin** | vault `2,120,000` **==** obligations `2,120,000`; `creator_fees` `0`; `protocol_fee(USDC)` `0`; user USDC `17,554,200` (20,000,000 − 5,000,000 + 2,554,200 net) — all exact |
| Quote-asset isolation | with three quote assets live, the APT vault (`115,351,400`) and tUSDC vault (`2,445,800`) were untouched by USDC activity |
| Stranded pre-fix funds moved into the vault | `0x8fda81d0…` — success |
| **Final reconciliation** | vault `242,600,000` octas **==** sum of both coins' `apt_raised` `242,600,000`, unclaimed creator fees `0`, `protocol_fees` `0` — invariant holds exactly |
| Curve math spot-check on chain | 1 APT → 344 whole tokens; price `100,000 + 1,000×344 = 444,000`; `creator_fees = 1 APT × 6 % × 90 % = 5,400,000` — all exact |

FLOW B, C and D are now verified with transaction hashes. The claim "trading
works" is supported. "Production ready", "audited" and "secure" are **not**.

---

## Fraud / honesty gate

The following claims must not be made until FLOW B, C and D have transaction
hashes on Testnet:

- "trading works"
- "creator fees can be claimed"
- "production ready" / "audited" / "secure"

Nothing here has been independently audited. `dex_migration`, `lp_rewards`,
`staking`, `limit_orders` and `onchain_chat` remain unreviewed.
