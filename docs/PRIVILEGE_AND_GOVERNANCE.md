> **LỖI THỜI (2026-10-15):** viết trước khi chốt burn LP khi tốt nghiệp (bỏ `recall_from_thala`)
> và trước khi bỏ phí integrator 0,2%. Bản đúng để làm theo: `docs/MAINNET_RUNBOOK.md`.

# Uptop — privileged surface, fund safety and governance

Read from the deployed source of `contract/sources/launchpad.move`
(package `memelaunchpad` @
`0xe18a0477a59951b1b4d13c7ab855f9505caa1f4cd9e410342154190b316909a2`, Aptos
testnet, chain 2, `upgrade_number` 5). Every claim below names the function it
comes from; nothing here is inferred from the interface.

## 1. Every entry point, its caller and its worst case

| Entry function | Who can call | What it can move | Worst case |
|---|---|---|---|
| `create_coin` | anyone | takes exactly `LAUNCH_FEE_OCTAS` (0.5 APT) from the caller, pays it to `TREASURY`; optional `dev_buy` from the caller into the vault | A creator can only spend their own funds. Cannot create a coin without paying the flat fee. |
| `buy` / `buy_with_min` | anyone | caller's quote into the vault; takes the curve's tokens out of the vault to the caller | Cannot exceed the curve's allocation (order is clamped, excess refunded). |
| `sell` / `sell_with_min` | any token holder | caller's tokens go back into the vault, quote paid out of it | Cannot pay out more than the curve's own `quote_raised` (asserted). |
| `claim_creator_fees` | **only the coin's own creator** | the coin's accrued creator fees, out of the vault | `assert!(c.info.creator == signer::address_of(creator))`. Another wallet cannot claim for a coin it did not create. Balance is zeroed on claim, so no double claim. |
| `stake` / `unstake` / `claim_rewards` | any wallet | its own tokens in and out of the vault; its own accrued reward out of the vault | `claim_rewards` pays only `Position.pending` for the caller, zeroed on claim. Cannot touch another wallet's position or the curve. |
| `execute_buyback` | **anyone** (permissionless) | the coin's own `buyback_reserve`, which is already inside the vault, spent on its own curve | `assert!(c.fee_mode == MODE_BUYBACK)` and the amount is that coin's reserve only. Cannot reach another coin's reserve or the curve's liquidity. Caller pays gas only. |
| `withdraw_protocol_fees(admin, quote_meta)` | **only `@memelaunchpad`** | the accrued platform fee for one quote asset | `assert!(signer::address_of(admin) == @memelaunchpad)`. It pays out `FeeTreasury.by_meta[quote_meta]` and zeroes it. It cannot reach the curve's pot, a creator's balance or a staker's pending reward. |
| `init_index(admin)` | **only `@memelaunchpad`** | nothing | Creates the `IndexStore` if missing; idempotent; already called on chain. |

`grep -n "public entry fun" sources` returns exactly those twelve.

## 2. User trading funds cannot be withdrawn

The vault (`Vault.signer_cap` → resource account
`0x7d7d36447e727c1effb3c5b38b0989d899ceb8142a1e73a54696fdb36348b8b6`) holds every
quote asset, and it is reachable **only** through three private helpers:

- `pull_quote` — withdraw from the trader, deposit into the vault.
- `push_quote` — transfer out of the vault to a named recipient.
- `complete_curve` — credit the pool's share of the vault (its 200M has been there since creation).

No entry point exposes the vault itself. The only paths out are the four
accounted ones above (`sell`, `claim_creator_fees`, `claim_rewards`,
`withdraw_protocol_fees`), plus the refund leg inside `buy_internal` returning
the caller's own overpayment. There is no `admin` path to the curve's balance and
no pause, so nothing can strand a holder.

`execute_buyback` deserves the explicit note because it is permissionless: it can
only spend the coin's own reserve, which was already collected as fees inside the
vault, and only when that coin's mode is `MODE_BUYBACK`. It is a "anyone may
press the button" function, not a withdrawal right.

## 3. Nothing can change fees, recipients, supply or the curve after launch

There is no setter for any of it:

- **Fee** — `TRADE_FEE_BPS`, `PLATFORM_FEE_BPS`, `DESTINATION_FEE_BPS`,
  `ANTI_SNIPE_T*_BPS`, `LAUNCH_FEE_OCTAS` are `const`.
- **Fee destination** — `Coin.fee_mode`, a struct field written once in
  `create_coin` and read in `book_fee`. No function writes it again.
- **Curve** — `CurveState.virtual_quote` / `virtual_token` are written once in
  `create_coin`. `execute_buyback` and buy/sell move `tokens_sold` and
  `quote_raised` only.
- **Supply** — `MintRef` / `BurnRef` live inside the coin record in the
  `Launchpad` resource. There is no public mint: the whole 1B is minted once in
  `create_coin`, into the vault. A buy takes curve tokens out of the vault, a
  sell puts them back, and the buyback burns what it takes, so total supply
  never rises after creation.
- **Treasury** — `TREASURY` is a `const` set to `@memelaunchpad`; the launch fee
  cannot be redirected without a new publish.

## 4. Upgrade authority — the real centralisation

| Item | Value |
|---|---|
| Published how | normal account (`uptopdev` profile), not a resource account |
| Upgrade policy | `compatible` (1) — **changeable** |
| `upgrade_number` | 5 |
| Who can upgrade | whoever holds the module account's private key |

`compatible` allows changed function bodies, added functions, added constants and
added modules. It rejects struct-layout changes and changes to the signature of an
existing public function. The policy is frozen at publish and cannot be loosened.

**Consequence, stated plainly:** the key holder can ship a version whose bodies
do something else — including moving the vault. Renouncing would remove that
power but also remove the ability to fix anything, and it is irreversible.

### Recommendation (do not act on it yet)

Do **not** renounce control now. Before mainnet, put the module account behind a
multisig or a timelock:

1. **Multisig, 2-of-3 or 3-of-5**, with the module account as a signer under the
   multisig so a publish needs several people. Requires moving the account, so it
   must be planned as a migration: publish the final package from the multisig
   account, then migrate users, or approve the multisig as an admin of the current
   account where the framework allows it.
2. **Timelock** on the publish path so an upgrade is visible for a fixed period
   before it can land.
3. **Disclose upgradeability** in the interface while the single-key window is
   open.
4. Only consider renouncing after the code is final, audited, and a recovery path
   (a new package plus a migration plan for existing coins) exists.

Any of these is a decision for the owner. It is not reversible and it touches
funds, so it is out of scope for this change set.

## 5. What is still not implemented (mainnet blockers)

1. **No DEX migration.** At sell-out `complete_curve` sets `migrated` and credits the
   20% pool allocation, which has been in the vault since creation. Buys stop, sells stay open, nothing is
   moved to a pool. No Aptos testnet venue takes a fungible asset as a pair.
2. **Staking is implemented but not surfaced.** Mode 1 (Holders) routes its 0.5%
   to `RewardState.acc_per_share`; with nobody staked it is diverted to the
   platform and counted in `diverted_to_platform`. The contract has
   `stake`/`unstake`/`claim_rewards` and the UI library exposes them, but no page
   calls them.
3. **No audit. Testnet only. No real funds.**
