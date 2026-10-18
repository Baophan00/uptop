> **LỖI THỜI (2026-10-15):** viết trước khi chốt burn LP khi tốt nghiệp (bỏ `recall_from_thala`)
> và trước khi bỏ phí integrator 0,2%. Bản đúng để làm theo: `docs/MAINNET_RUNBOOK.md`.

# Uptop — verification and security review

What the interface claims, what the chain actually says, and where the two were
made to agree. Every number here was read from Aptos testnet; the commands are
given so anyone can repeat them.

Package under test: `0xe18a0477a59951b1b4d13c7ab855f9505caa1f4cd9e410342154190b316909a2`
(module `launchpad`). Node: `https://fullnode.testnet.aptoslabs.com/v1`.

> **Status.** This file records what was verified on the chain for the revision
> that is live at that address (`upgrade_number` 5, bytecode `83d5d9d9…`, a flat
> 2% per trade). A later revision replaces that fee model with a per-coin slider
> and a flat 0.5 APT launch fee; it compiles, its whole suite passes and its
> artifact is `e18d78d8…`, but it has **not been published**, so nothing in it is
> on chain yet. Figures below describe the live revision unless the text says
> otherwise.

---

## 1. Do the displayed numbers match the chain?

Read with `POST /view`, function `<pkg>::launchpad::<name>`.

| What the site shows | Chain call | Result |
|---|---|---|
| Coins created | `coin_count()` | `2` |
| Per-coin price | `coin_curve(token)[0]` | Mascot `1241` → `0.00001241` /token · UPTOP `2` → `0.00000002` |
| Market cap | price × 1e9 supply | Mascot `12,410` (≈ $10.1k) · UPTOP `20` (≈ $16) |
| Volume | `coin_curve(token)[3]` | Mascot `26.51749` APT · UPTOP `1.00000` APT |
| Trades | `coin_curve(token)[4]` | Mascot `6` · UPTOP `1` |
| Curve progress | `tokens_sold / 800,000,000` | Mascot `0.13%` · UPTOP `4.24%` |
| Quote raised | `coin_curve(token)[1]` | Mascot `12.450792` APT · UPTOP `0.980000` APT |
| Holders | `holder_count(token)` | Mascot `1` · UPTOP `0` |
| Fee model | `fee_model()` | `(200, 100, 100)` = 2% total, 1% platform, 1% coin |
| Graduation point | `migration_threshold()` | `3897435897435` = 38,974.36 APT |

> **2026-10-12, graduation exercised on testnet.** `VIRTUAL_QUOTE_PER_DECADE` was
> lowered `13_300` → `3` for the day (tx
> `0xcd21661700f3292ddb58ecab2621e6991579497b19feea1de21e895737b33993`, so a curve
> sold out at ~8.79 APT) and **restored to `13_300` the same day** (tx
> `0xa66cbfa3f6567fa84659fdb6071916c9a45ea30c11ee7f316af91bcc3a4398a1`). Every
> number above is therefore read from the standard curve again:
> `migration_threshold()` = `3897435897435` = 38,974.36 APT. Two coins graduated
> during the window and keep the virtual reserve they were created with
> (`CurveState.virtual_quote`), so the coins created before the change were never
> touched: their price and market cap read exactly as they always did.

Two of these were **wrong on the site before this pass** and are fixed:

- **The trade table's price column showed the raw curve integer**, e.g. `1241.0000 APT`
  for a fill that cost 1.9 APT. The value is quote base units per token base
  unit; dividing by the quote decimals is what makes it a price. The fix
  introduced one shared conversion (`pricePerToken` in `lib/curve.ts`) that the
  market cap uses too, so the price column, the chart and the market cap cannot
  disagree again.
- **`holders_page` listed the same wallet twice.** A wallet that sells out is
  removed from the holder table but stayed in the display list; when it bought
  back in it was appended a second time. The page rendered two identical rows.
  Fixed on chain in both directions — the write no longer appends a duplicate,
  and the read skips an address that already appeared (which repairs the rows
  already stored). `23/23` Move tests, including a test for exactly this case.

## 2. Do trades actually work end to end?

Yes, and the evidence is the coin's own index, not a claim:

```
recent_trades(Mascot) →
  BUY  tokens=155,574,459,884  quote=1.93064 APT  price=1241  @ 11:57:19Z
  BUY  tokens=349,324,417,178  quote=4.33707 APT  price=1241  @ 12:14:32Z
  SELL tokens=550,745,000,000  quote=6.69981 APT  price=1240  @ 12:15:17Z
  BUY  tokens=496,238,534,056  quote=6.15962 APT  price=1241  @ 12:15:38Z
holders_page(Mascot) → 0xd8d04850… · 496,238.534056 MASCOT
holder_count(Mascot) → 1
```

So: a first buy, repeat buys, and a partial sell all executed on chain, and the
resulting balance is the one the holder view reports. The seller's row is a
single row with the remaining amount — the buy-back-in case that used to
duplicate.

What is **not** proven by the above, stated plainly: a full exit by a real
wallet (covered by a unit test, not by a live trade), a rejected or aborted
transaction surfacing correctly in the interface, and the wallet-level flows
(connect, sign, reject, network switch) — those need a real Petra session, which
the review environment did not have.

## 3. Fees — the real ratios and who can touch them

**New revision (built and tested, not published):** every coin carries its own
total trade fee, chosen by its creator from **0% to 2%** at launch and frozen in
the coin. The platform takes **30% of the coin's fee** of the trade, inside
that fee, never on top: 0.60% at a 2% coin, 0.30% at a 1% coin. The coin's
destination receives the remainder. A coin at
0% pays the platform nothing and charges the trader nothing outside the launch
window. Read a coin with `fee_model(token)` → `(total, platform, destination)`.

`MAX_FEE_BPS = 200`, `PLATFORM_FEE_BPS = 30`, and `fee_bps` is a field of the
coin, written once in `create_coin`. There is no setter for either the fee or the
destination: `grep -n "public entry fun" sources` returns the same twelve
functions as before, and none of them writes `fee_bps` or `fee_mode`.

| Element | Where it goes | Can it be changed? |
|---|---|---|
| 30% of the coin's fee | `FeeTreasury`, withdrawn by the module account per quote asset | No setter exists |
| the remainder | one destination, chosen at launch | **No setter** — immutable |

The destination follows the mode fixed at creation:

| mode | Destination | Claim rights |
|---|---|---|
| 0 | creator | `claim_creator_fees` asserts the caller IS `coin.creator`; the balance is zeroed on claim, so it cannot be claimed twice |
| 1 | stakers of that coin | `stake` / `claim_rewards`, paid in the quote asset; with nobody staked the share is routed to the platform and counted in `diverted_to_platform` |
| 2 | buyback & burn | `execute_buyback` asserts the coin's mode is 2 and spends only that coin's reserve; on a sold-out curve the reserve is credited to stakers instead of sitting still |

The interface now shows a coin's real fee and its split, surfaces staking for
mode 1 and a run-buyback button for mode 2, and states the launch fee (0.5 APT)
separately from network gas and the optional opening buy.

**Live revision, for contrast:** a flat **2% per trade** split by the chain
(`fee_model()` = `(200, 100, 100)`), no launch fee, and a flat 5% surcharge on
buys for the first 10 seconds. The interface at that time presented a 1% fee and
did not surface staking, so a Holders coin's share always went to the platform —
that gap is what this revision closes.

## 4. Security review before mainnet

**What cannot be done — checked in the source, not assumed:**

- **No mint by anyone outside the contract.** The `MintRef` lives inside the
  coin's record in the `Launchpad` resource. There is no public mint entry
  point, so neither the creator nor a buyer can create tokens. Minting happens
  once: the whole 1B at creation, into the vault. A buy takes curve tokens out of
  the vault, on chain, rather than creating them.
- **No withdrawal from the curve's pot.** The `Vault` (the quote the curve has
  raised, plus the withheld pool allocation) is touched only by internal
  `pull_quote` / `push_quote` / `complete_curve` calls. There is no entry point
  that lets the module account take it.
- **No pause, no freeze, no setting changes after launch.** The only admin entry
  points are `withdraw_protocol_fees` (its own treasury, admin-asserted) and
  `init_index` (one-time). No function changes a coin's fee mode, curve or
  supply.
- **Arithmetic** is checked: Move aborts on over/underflow, and the curve's
  rounding was made to fall in the curve's favour so rounding cannot be farmed.
  A 200-step adversarial buy/sell loop in the test suite extracts nothing.

**The one real gap found — and fixed in this pass:** `buy` and `sell` had no
slippage bound. The price is set by the curve and moved by whoever trades before
you, so a buy could fill at a materially worse price than the interface quoted,
with nothing in the transaction to prevent it. `buy_with_min` / `sell_with_min`
now enforce `>= min_tokens_out` / `>= min_quote_out` against the amount actually
delivered, sharing one internal with the existing paths so the two cannot drift.

Proven on the live package, not just in unit tests — a real `buy_with_min` call
with an unreachable floor, from a funded account:

```
tx  0xf2c01d8c7caa6f628ed87a3081090f93a310d335b81cbc8c3eed000f56191b2f
Move abort in <pkg>::launchpad: E_SLIPPAGE_EXCEEDED(0x11)
```

and the coin's state was byte-identical afterwards — `tokens_sold`
`1,003,549,203,929`, `volume` `2,651,748,939`, `trades` `6`, all unchanged, so a
rejected trade leaves nothing behind. The ABI on chain exposes both
`buy_with_min` and `sell_with_min`.

**What remains, stated rather than hidden:**

- **The module account can upgrade the package.** That is a real power: a future
  version could change behaviour. Publishing is not renounced, and that should be
  disclosed on the site (the transparency block does). Mainnet should either
  renounce the upgrade capability or move it to a timelock/multisig — the package
  was published on a normal account precisely so this stays possible.
- **Migration to a DEX is not implemented.** At sell-out `migrated` is set and
  the pool allocation is minted, but no Aptos DEX on testnet accepts a fungible
  asset as a pair, so there is nowhere to send the liquidity. Sells stay open
  after sell-out — locking them would trap holders in a token they could not
  exit.
- **No audit.** Testnet only. No real funds.

## 5. How to reproduce

```sh
NODE=https://fullnode.testnet.aptoslabs.com/v1
PKG=0xe18a0477a59951b1b4d13c7ab855f9505caa1f4cd9e410342154190b316909a2
curl -s $NODE/view -H 'Content-Type: application/json' \
  -d "{\"function\":\"$PKG::launchpad::coin_count\"}"
curl -s $NODE/view -H 'Content-Type: application/json' \
  -d "{\"function\":\"$PKG::launchpad::coin_page\",\"arguments\":[\"<coin>\",\"100\",\"100\"]}"
```

The same three calls are what the interface itself makes — one call for the whole
coin page, one for the wallet's balances — because the node rate-limits anonymous
callers at 25,000 compute units per 300 seconds per IP.

---

# Published revision: per-coin fee slider and a 0.5 APT launch fee

The revision archived above was replaced on 2026-10-11 by a new package at a new
address. Both are live; nothing was taken offline.

| | |
|---|---|
| Package | `memelaunchpad` at `0x49059c6b870a110318bf9ce58577c52bacba700127addf907076f7d9b812f320` |
| Modules | `launchpad`, `onchain_chat` |
| Publish tx | `0x5641614bc9b602200025f5e06fbe037fbd23e9a5fdd32b3251649992fd990a04`, gas used 120,468 |
| Policy | `compatible` (upgradeable), `upgrade_number` 0 |
| Bytecode | 16,329 bytes, sha256 `74c732b427ffcad253cd5b8c6218126ab8f7bd0c14c7b2cba1b4b154b97c0b9a` |
| Hash check | a clean `aptos move compile` of the same tree reproduces that hash exactly, and it equals the module the node serves |
| Local suite | 42 / 42 pass |

`init_module` ran on publish: `Launchpad`, `Vault`, `FeeTreasury`, `IndexStore`
and `ChatRegistry` all exist at the new address, so no follow-up call is needed
and the first trade is indexed.

## Evidence from a real coin on testnet

Created `SmokeCoin150` at `0xc3b48ea565987535fcb6546fea42b1c93fe0359316575cf2b71355942981436e`
with a fee the previous revision could not express, **1.5%** (150 bps), mode
creator, no dev buy, APT quote. Create tx
`0xf2a746911a3e926fa56203f2580dd5865a80ad3c747f04b3d0d369f03cac94d4`.

Read back from the chain, not from the interface:

- `fee_model(token)` → `(150, 30, 120)`; `coins_page()` carries the same 150 in its
  new ninth vector; `fee_destination(token)` → `(0, 0)`.
- `launch_fee()` → 50,000,000 octas; `treasury()` → the module address;
  `max_fee_bps()` → 200; `platform_bps_for(20)` → 20, so a coin under 0.3% hands
  over only what it charges.
- `anti_snipe_bps_for` → 500, 300, 100, 0, 0 at ages 0, 1, 2, 3, 10.

Then a real buy of 0.1 APT (tx `0x9f1f60f4cb517de0dff87697cbfe202ad7744bb9d713f2484cf9db7d0fde5185`).
The transaction's own event states the split, so it cannot be misread:

```
CoinBought { quote_amount: 10_000_000, fee: 150_000,
             platform_fee: 30_000, coin_fee: 120_000, mode: 0, new_price: 1239 }
```

1.5% of the trade, of which the platform took exactly 0.3% and the coin's
destination exactly 1.2%. `protocol_fee(APT)` rose to 30,000, the curve's raised
figure moved by 9,850,000 (the trade minus the fee), and `coin_curve` recorded
120,000 owed to the coin. `buy_estimate` for 1 APT reports a 1,500,000 fee.

`claim_creator_fees` then paid the creator: the balance moved by exactly
+120,000 − 14,000 (gas), so the claim paid the full amount owed and no more.

The launch fee is charged inside `create_coin` before any state is built; the
create transaction's events show `Withdraw`/`Deposit` of 50,000,000 and a
`LaunchFeePaid` event naming the creator, the treasury and the amount. In that
test the creator happened to be the treasury itself, so the balance could not
move; the unit test `test_create_coin_charges_the_launch_fee` covers the distinct
addresses case and asserts the treasury gains exactly 50,000,000.

## Graduation implemented: the pool, as an in-place upgrade

Published as an **upgrade at the same address**, so nothing was lost: `upgrade_number`
0 → 2, bytecode now `507198bf…`, 18,162 bytes, tx
`0x5f45409cd4e4795cd21829b51bf9fb49a58880d057ef8c20c4bc1a98092f1b0f`. The earlier
tx `0x814e492d…` was the first step of the same change.

What changed:

- `complete_curve` also announces the pool it opens, and a sold-out curve keeps
  trading: `buy_internal` and `sell_internal` route to the pool once `migrated` is
  true, with the same fee model, the same destinations and the same event shapes.
- A pool sell puts the tokens **into the pool** rather than burning them, so supply
  is fixed at the full billion after graduation.
- `execute_buyback` on a graduated coin spends its reserve into the pool and burns
  what it buys, instead of crediting stakers.
- New read-only views: `pool_live`, `pool_reserves_of`, `pool_price`,
  `pool_buy_estimate`, `pool_sell_estimate`. `buy_estimate` and `sell_estimate` now
  answer from the pool for a graduated coin, so no client can quote the wrong source.
- **No new entry point.** The ABI's twelve callable functions are unchanged, so no
  integration breaks.

Verified on chain: the bytecode hash matches a clean local compile, the existing
coin, its fee model and the account balance all survived the upgrade untouched, and
`buy_estimate` still answers from the curve for a coin that has not graduated.

Local suite: **48 / 48**, six of them new for the pool — the opening reserves and
price against the curve's closing price, a buy and a sell after graduation, a round
trip that cannot extract value with a 1% fee and again with no fee at all, the pool
being impossible to empty by an enormous buy or sell, and the buyback burning out of
the pool.

**Not exercised on chain: the pool path itself.** Selling a curve out costs
38,974.36 APT and the testnet account holds about 10.7, so no coin on testnet has
ever graduated. The pool's live behaviour rests on the unit tests, which run exactly
the arithmetic the chain will run. Stated here rather than implied away.

## Delegation for an external DEX: not needed, and not possible today

An external venue would need a testnet deployment whose pools accept a Fungible
Asset. Thirteen candidate addresses were probed on both chains; none exists there.
The two venues that do speak FA (Thala, Cellana) are mainnet-only, Hyperion publishes
no address, and Panora is a routing layer that rejects the testnet chain id before it
checks credentials. `DEX_MIGRATION_OPTIONS.md` carries the evidence, the confidence
level of each claim, and the venue comparison behind building the pool in-contract.

## A handover the site can see (2026-10-12)

`dex_venue.move` records a handover and publishes one view for it (compatible upgrade,
tx `0x1c08c183…`, sequence 28 — a new module, so its `init_module` ran on the upgrade and
nothing already published changed shape). Reads, against testnet:

- `dex_venue::handover_count()` → `0`, which is right: the demo coin was moved before the
  record existed, so it has no row — and is found anyway through the venue's own pair list.
- `liquidity_pool::liquidity_pool_address_safe(0xa, 0xb214a2c2…, false)` →
  `[true, 0xb016147b014539d60cfc3a625202a45b78a3c0f6bebafb91740b78a0fbf0e3bf]`.
- `router::get_amount_out(100000000, 0xa, 0xb214a2c2…)` → `[10099153100798, 200000]`:
  10.099M tokens for 1 APT, and the venue's own 0.002 APT fee on it.
- `liquidity_pool::pool_reserves<LiquidityPool>(0xb016147b…)` → 12.6919 APT / 138.533M
  tokens, matching the page exactly.

The trade path itself was exercised as the page sends it, with the same argument shapes
(`[amount_in, amount_out_min, from, to, is_stable, recipient]`), simulated against the
live chain from the account holding both assets: **buy 1 APT → success, sell 1,000 GRAD →
success**, each emitting `liquidity_pool::Swap` and neither touching the contract's pool.
Simulated rather than signed because the shapes are the thing under test, and a signed
trade would only re-prove what the CLI runs already showed.

On the live site, against the demo coin: the coin page reads `Venue quote reserve
12.6919 APT`, `Venue GRAD reserve 138.5M GRAD`, `Venue price 9.16e-8 APT` and a `$81`
market cap (the venue's price × the fixed 1B supply), where it read `0 APT` before; a
1 APT buy quotes `≈ 10.1M GRAD` received / `9.6M` minimum (5% slippage) / `0.002 APT` fee
with the note "Quoted against the venue's own pair"; the graduated board shows the same
numbers and "Liquidity on a public DEX". A coin whose pool is still the contract's own
(`mydoge`, 6.6068 APT / 266.1M tokens) is unchanged on both surfaces.


## A dial per pair: a dollar pair graduates at 12 000 (2026-10-16)

He asked for the stablecoin target to be pinned at a round 12 000 while the APT pair
keeps 15 000.7326 — and for everything downstream of that number to stay correct.

Until now one constant scaled by decimals (`virtual_quote_for(decimals)`) made both
pairs read the same whole-unit number, because the decimals cancel against the display
scale: an APT pair and a USDC pair both read 15 000.7326 and only the symbol differed.
A per-pair target is a Move change, never UI copy.

Change — compatible upgrade, tx `0x9bfa2e5931a0dccf491e13fa4323b442fb0e43e92b8acf211ef54d9e062f6a98`,
profile `uptopv3`, package `0xdc2f9c69c2c5b17089471cef62c21abc8f51fcc28fe513fa6ecf18867e71376e`
(sequence 17; `upgrade_number` is now 1). `contract-mainnet/` and `contract-testnet-v3/`
carry the same file, only the ThalaSwap manifest address differs.

- `VIRTUAL_QUOTE_PER_DECADE_FA = 4_095` is the dial for a fungible-asset quote:
  `4 095 × 800 000 000 000 000 / 273 000 000 000 000 = 12 000` exactly, so a dollar pair
  sells out at 12 000.000000 in ANY FA decimals.
- `virtual_quote_for(quote, decimals)` and `virtual_quote_per_decade(quote)` are the only
  places the two geometries differ; `sellout_quote(quote, decimals)` follows from them.
- New view `sellout_quote_for_pair(quote, quote_meta)` returns the target a coin launched
  NOW on that pair would carry, so no client has to re-implement the geometry.
- `migration_threshold()` deliberately stays the APT figure (`sellout_quote(1, 8)`).
- Every coin freezes its dial at creation (`CurveState.virtual_quote`) and
  `sellout_quote_for(token)` reads the coin, so coins already on chain keep their target.

Verified against testnet, 2026-10-16:

- `migration_threshold()` → `1500073260074` (unchanged).
- `sellout_quote_for_pair(1, 0x0)` → `1500073260074`.
- `sellout_quote_for_pair(2, 0x69091f…2832)` → `12000000000` = 12 000.000000 USDC.
- Guards hold: a pair id outside {1, 2} aborts `E_INVALID_QUOTE(0x8)`; an FA pair with a
  metadata object that does not exist aborts `E_INVALID_QUOTE_META(0xe)`.
- All three coins on the package still read `1500073260074` through `sellout_quote_for`:
  no existing coin was restated.

Offline: Move suite 93/93 — two new tests pin both targets and assert that a dollar-pair
curve driven to sell-out raises exactly `12 000 000 000` base units, with the fee model
running on top exactly as before. Frontend suite 62/62 — `tests/graduation.test.ts` pins
the mirror so a one-sided constant change cannot ship.

Side effect to state plainly: one dial moves the opening market cap and the raise
together, so a dollar pair now opens 20% lower (4 095 whole USDC against 4 771 APT) and
its price multiple is unchanged at ~15x.

Frontend, same change: `config.ts` gains `virtualQuotePerDecade` and the `graduationQuote*`
helpers take the quote id; `curvePrice` in `data.ts` now uses the coin's OWN stored dial
when the read carries it (the board list falls back to the pair dial, because
`curves_page` carries no per-coin reserve); Stats reads the dollar figure from
`sellout_quote_for_pair` instead of a copy, so the two cannot drift.
