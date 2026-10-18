> **LỖI THỜI (2026-10-15):** viết trước khi chốt burn LP khi tốt nghiệp (bỏ `recall_from_thala`)
> và trước khi bỏ phí integrator 0,2%. Bản đúng để làm theo: `docs/MAINNET_RUNBOOK.md`.

# Graduation: where a sold-out curve goes

Status: **implemented (Option A) and published.** Verified on testnet at
`0x49059c6b870a110318bf9ce58577c52bacba700127addf907076f7d9b812f320`,
`upgrade_number` 2, bytecode `507198bf…`, 18,162 bytes. This file is also the
decision record: the venue evidence below is why Option A was built rather than an
adapter for an external DEX.

## What graduation is now

When a curve sells its whole 800M allocation, the same transaction that closes it
opens a **constant-product pool inside the contract**: the quote the curve raised
becomes one side, the 200M tokens held back from supply become the other. There is
no gap between the curve closing and the pool existing, because the handover is one
atomic step inside the buy that sells the curve out.

Trading then continues in both directions, forever, at the same fee model: the
coin's own `fee_bps`, the platform's 30% of it taken inside, and the rest
accruing to the destination the creator chose at launch.

- **The pool stores nothing of its own.** The quote side is `quote_raised`, which
  every trade already keeps current, and the token side is the vault's balance for
  that coin, which is exactly the pool side because the handover is the only thing
  that ever puts this coin's FA into the vault. That is why this shipped as an
  in-place upgrade with no new resource, no new struct field and no initialisation
  call.
- **There is no LP token.** Liquidity is contract state, exactly as the curve was,
  so nothing can be withdrawn and no rug becomes possible where none was before.
  The cost of that choice is that the coin trades on this site only; Panora does
  route to `Emojicoin`, which uses the same in-protocol design, so the door is not
  permanently closed (see the Panora section below).
- **A sell after graduation puts the tokens into the pool instead of burning
  them.** A curve only ever shrinks, so burning is right there; a pool needs both
  sides to keep pricing, and burning a seller's tokens would leave it unable to
  fall back. Supply is fixed at the full billion after graduation and what moves is
  where those tokens sit.
- **Buyback and burn now does what it says.** The reserve was previously credited
  to stakers on a sold-out curve because there was nothing to buy; it now buys the
  coin out of the pool and burns what it buys, so the price rises and supply falls
  with no money leaving the vault.
- **Neither side can be emptied.** The buy and sell math rounds so that a trade can
  never take the whole of a reserve, which leaves the pool a price for the next
  trade and means no trade can brick a coin.

### Handover, measured

Read off the chain (`curve_params`): `virtual_quote = 1.33e12` octas,
`virtual_token = 1.073e15` base units, curve sells `8e14`, pool keeps `2e14`.

| | |
|---|---|
| virtual quote at sell-out | 5,227,435,897,435 octas (52,274.36 APT) |
| raised | **3,897,435,897,435 octas = 38,974.36 APT** |
| curve's closing price | 19,148.12 octas per whole token |
| pool opening at (raised, 200M tokens) | 19,487.18 octas per whole token |
| discontinuity | **+1.77%** |
| opening market cap at 1B supply | 194,871.79 APT |

A pool funded with exactly the raise and the held-back tokens opens within 1.8% of
where the curve stopped, so the handover is not a cliff. The curve was parameterised
for that: the raise and the pool allocation are worth the same at the closing price.

### What is proven, and what is not

- **Proven by test:** 48 unit tests, six of them new for the pool, covering the
  opening reserves and price against the curve's close, a buy and a sell after
  graduation, a round trip that cannot extract value with a 1% fee and again with
  no fee at all, the pool being impossible to empty by an enormous buy or sell, and
  the buyback spending its reserve into the pool and burning.
- **Verified on chain:** the upgrade landed in place (`upgrade_number` 0 → 2, hash
  matched against a clean local compile), the existing coin and its fee model and
  the account balance all survived untouched, the entry-point list is unchanged at
  12, and `buy_estimate` still answers from the curve for a coin that has not
  graduated.
- **Exercised on chain, 2026-10-12.** The pool path has now run on live testnet.
  Two coins graduated: `0xb214a2c2…`, which sold its curve out on a single 10 APT
  buy, and `0xbd17a616…`. Read back from the chain after trading went both ways:
  `migrated` stayed true, `tokens_sold` stayed at exactly
  `800,000,000,000,000`, the pool opened on `(879,120,880, 200,000,000,000,000)`
  and moved from there on every later trade, and a sell of 1,000,000 tokens put
  those tokens into the vault rather than burning them. This cost one temporary
  lowering of `VIRTUAL_QUOTE_PER_DECADE` to `3` (restored the same day), because
  at 38,974.36 APT a testnet curve is unreachable with faucet funds.

## The problem

A coin's curve sells 800M of its 1B supply. At that moment buys stop. Sells stay
open, so nobody is trapped, but the coin no longer has a two-way market and the
38,974.36 APT the curve raised sits in the vault doing nothing. "Migration" is the
step that turns a finished curve into a pool.

## What a migration target must satisfy

1. Have a deployment **on testnet**, so it can be exercised before mainnet.
2. Accept a **Fungible Asset** pool. Our coins are FAs; a venue that only speaks
   legacy `Coin` would pool a wrapper, not the token, and every aggregator would
   see the wrapper as the asset.
3. Publish a callable **create-pool-and-add-liquidity** interface.

## Venue evidence (probed 2026-10-11 against both fullnodes)

| Venue | Package address | Testnet | Mainnet | Speaks FA | Verdict |
|---|---|---|---|---|---|
| Liquidswap (Pontem) | `0x190d44266241744264b964a37b8f09863167a12d3e70cda39376cfb4e3561e12` | **0 modules** | 17 modules | **no** (`liquidity_pool`, `router*` are all `Coin`) | unusable for an FA coin |
| Thala | `0x6f986d146e4a90b828d8c12c14b6f4e003fdff11a8eecceceb63744363eaac01` | **0 modules** | 22 modules | **yes** | mainnet only |
| Cellana v1-core | `0x4bf51972879e3b95c4781a5cdcb9e1ee24ef483e7d22f2d903626f126df62bd1` | **0 modules** | 13 modules | **yes** (`liquidity_pool`, `router`) | mainnet only |
| Hyperion | no published package address; docs point at a Move dependency (`hyperfluid-interface`) | unknown | unknown | unknown | blocked: nothing to integrate against |
| PancakeSwap Aptos, AnimeSwap, Econia | the addresses checked | 0 modules | 0 modules | n/a | not deployed at those addresses |
| Panora | aggregator, not a venue | **`chainId=2` → 400 Invalid chainId** | `chainId=1` → 401 "API key is required" | n/a | routes to venues; cannot be a target |

### Panora in detail (2026-10-11)

Their own docs define exactly one chain: *"Default chainID is 1 for Aptos Mainnet"*,
and the sources page says *"Panora currently supports the below mentioned liquidity
sources on **Aptos mainnet**"*. Probed live: every chain id other than 1 (0, 2, 3,
11, 21, 101, 501) returns `400 Invalid chainId` **before** any credential check,
while `chainId=1` returns `401 API key is required`. So testnet is not a key or
access problem: the endpoint does not recognise the chain.

The key itself is free and published: their docs carry a **Public API Key** with the
note that its limits "should be sufficient for most use cases", and higher limits are
obtained by a Discord ticket. Nothing needs to be bought to call it on mainnet.

The 20 liquidity sources they route to on mainnet: Caliber, ThalaSwapV3, Hyperion,
ThalaSwapV2, TappExchange, Cellana, LiquidswapV0.5, ThalaSwapV1, Booster,
LiquidswapV0, PancakeSwap, Sushiswap, AmnisLSD, ThalaLSD, Emojicoin, AnimeSwap,
Cetus, Aptoswap, Aux, Earnium.

Two entries matter for the decision below:

- **LiquidswapV0.5 is listed** — that is the Liquidswap generation that speaks
  Fungible Asset. The address probed above (`0x190d4426…`) is the V0 package, which
  is coin-only, so this is a second, newer deployment with its own address.
- **Emojicoin is listed.** Emojicoin's pool lives *inside its own protocol*, with no
  external AMM, and Panora still routes to it. So an in-contract pool is not
  permanently invisible to aggregators: the silo opened once the aggregator
  integrated it. That is the honest weight of Option A's only real downside.

## Confidence: what is proven, what is inferred, what is still open

Negative claims ("no venue exists") are the weakest kind, so they are labelled
here rather than stated flat.

| Claim | How it was checked | Confidence | What would overturn it |
|---|---|---|---|
| Liquidswap's package `0x190d4426…` is mainnet-only and coin-only | module list pulled from both fullnodes: 17 modules mainnet, **0 on testnet**, zero `FungibleAsset` mentions | high | nothing for that address |
| The 6 addresses in Pontem's own SDK README are not on testnet | probed all 6 (plus the LP account) on both fullnodes: **0 modules on testnet** each | high | nothing for those addresses |
| Thala and Cellana speak FA but have no testnet deployment | 22 and 13 modules on mainnet (both FA-aware), **0 on testnet** | high | a second, unlisted testnet deployment |
| Panora serves mainnet only | their docs define chain 1 only; every other chain id returns `400 Invalid chainId` **before** the key check, chain 1 returns `401` | high | a separate testnet endpoint or key |
| The probe method itself works | the control sample (our own package) is found on testnet with 2 modules | high | n/a |
| **No venue anywhere on testnet can host our coin** | 13 candidate addresses probed across both chains | **medium** | an AMM deployed at an address not in any doc I could reach |
| Hyperion is unusable | not verified. No package address is published, so **no Hyperion address was ever probed** | **unknown** | their team publishing an address, then probed |
| LiquidswapV0.5 (the FA generation Panora routes to) is absent from testnet | inferred from its absence in the SDK address list, not from its own address, which is not public | **low** | its address appearing and being probed |
| The other 13 sources Panora lists (Caliber, TappExchange, Booster, Aux, Earnium, Aptoswap, …) are absent from testnet | **not checked — their addresses are unknown** | **unknown** | addresses obtained from Panora, then probed |

So the accurate statement is: *no venue I could find, at any address any
documentation would give me, is deployed on testnet with a Fungible-Asset pool.*
That is not the same as "no such venue exists", and the difference matters
because the remaining unchecked venues are exactly where a testnet deployment
would most plausibly be hiding (newer, smaller teams ship to testnet first).

### This does not decide whether testnet is needed

Whether a venue exists on testnet and whether **our** code needs testnet are two
different questions:

- Option A's pool lives in our own contract, so it is **fully testable on
  testnet** end to end, venue or no venue. Skipping testnet here buys nothing and
  gives up the only place the migration logic can be exercised before real money
  moves.
- Option B's venue call can only be run against a chain where the venue exists.
  If that is mainnet, the safe shape is: prove every local part on testnet (curve
  close, pool seeding, guards, rounding, vault reconciliation, the reconciliation
  equation), then make the first mainnet migration a **small test coin**, not a
  real one.

A migration moves ~38,974 APT per coin into a pool. Untested code that moves that
much is the exact class of failure the rest of this repository is written to
avoid, and testnet costs a faucet.

### Two facts that are easy to get wrong

- **Panora is a routing layer, not a destination.** It routes to pools that
  already exist on a venue. Enabling it, or even having it on testnet, does not
  give a coin somewhere to graduate to. Today it rejects the testnet chain id
  before it checks credentials at all, so testnet support is not a key issue.
- **The highest-liquidity DEX is the worst fit here.** Liquidswap has the deepest
  mainnet liquidity and is the only candidate with zero `FungibleAsset` mentions
  in its 17 modules. Pick by asset standard and network, then liquidity.

## The handover math, from the live curve parameters

Read off the chain (`curve_params`): `virtual_quote = 1.33e12` octas,
`virtual_token = 1.073e15` base units, curve sells `8e14`, pool keeps `2e14`.

| | |
|---|---|
| virtual quote at sell-out | 5,227,435,897,435 octas (52,274.36 APT) |
| raised | **3,897,435,897,435 octas = 38,974.36 APT** |
| curve's closing price | 19,148.12 octas per whole token |
| pool opening at (raised, 200M tokens) | 19,487.18 octas per whole token |
| discontinuity | **+1.77%** |
| opening market cap at 1B supply | 194,871.79 APT |

So a pool funded with exactly the raised quote and the held-back tokens opens
within 1.8% of where the curve stopped. The curve was parameterised for that: the
raise and the pool allocation are the same value at the closing price. There is
no cliff to arbitrage.

## Option A: a permanent pool inside the contract

At sell-out, the raised quote and the 200M tokens become a constant-product pool
whose state lives in the launchpad. Buys and sells route through it forever.

- Fits the published package without a new address: the pool's state goes in a
  **new module** (adding a module is compatible and its `init_module` runs on
  upgrade), and `buy_internal` / `sell_internal` route to it when the coin is
  migrated. No struct on the existing `Coin` changes.
- Every fund already sits in the vault, so the vault stays the single accounting
  source and the reconciliation equation still holds.
- **There are no LP tokens**, so there is nothing to withdraw and no rug becomes
  possible where none was before. This is the property an external venue cannot
  offer: pooling out creates a real LP position, and if it lands in a wallet the
  coin becomes rug-able.
- Rounding follows the house rule (`ceil` at every division, favouring the pool),
  and the coin's trade fee and its three destinations keep working identically
  after migration.
- Cost: the coin trades **only on our own site**. No aggregator routes to an
  in-contract pool unless it integrates us directly. `emojicoin.fun` on Aptos made
  this same choice deliberately.
- Verifiable on testnet today, end to end: sell the curve out, migrate, then buy
  and sell against the pool and check the vault to the octa.

## Option B: hand the liquidity to an external venue

The classic "graduation to a DEX": the coin becomes tradable on a public venue and
every aggregator can route to it.

- **Blocked today, on facts rather than effort.** No venue with FA pools is
  deployed on testnet; Hyperion publishes no address; the interfaces for creating
  a pool on Thala or Cellana are not published.
- Writing it now means inventing a function signature and a package address. A
  plausible-looking call that was never verified is worse than an honest gap: it
  compiles, it may even simulate, and it fails on mainnet day.
- It also introduces LP custody, so the LP would have to be burned or time-locked
  and that fact published.

## What is the same in both options

Whichever target is chosen: buys stop at the threshold (already true), sells stay
open (already true), graduation is one permissionless transaction, and the
handover is a single event so there is no window where the curve has closed and
the pool does not exist yet.

## Decision

Owner's call, because the two differ in what the product is rather than in
quality: an in-contract pool trades on our site only, an external venue is
reachable by every aggregator but cannot be built or tested today.

Recommendation: build A now so graduation is real and verifiable, and keep B as a
one-flag switch for mainnet day, when a venue with published addresses and an FA
pool exists. The venue registry (one entry per venue with `verified`, `enabled`,
`networks`) is the seam that makes the switch a small change rather than a
rewrite.


## Option B, exercised on testnet (2026-10-12)

The handover to an external FA DEX is not a plan any more: it was built and run end
to end, because no venue with FA pools exists on testnet at any published address.

- **The venue.** The `swap` FA DEX from `aptos-core` (`aptos-move/move-examples/swap`)
  was published to testnet with `aptos move create-resource-account-and-publish-package`
  at `0x8ca8e1ef9d3fab8ca953ffc7f1c4f9f2b7083929e9b830afe453ba39e1cfb8ec`
  (deployer `0x19a514f2…`, tx `0x8242b983…`). Its `liquidity_pool::initialize()` has to
  be called once before any pair can be created (tx `0x397c1b4f…`); without it the first
  `create` aborts on the missing `LiquidityPoolConfigs`.
- **The handover.** `launchpad::graduate_to_dex(token, is_stable)` is a new additive
  entry point (compatible upgrade, tx `0xa52da209…`). It also writes the record below, in
  the same transaction. It withdraws a sold-out coin's
  whole pool from the vault, creates the venue's pair, deposits both sides, and sends the
  LP position the venue mints to the dead address in the same transaction. The contract's
  own pool is then zeroed, so its buys and sells fail closed instead of pricing against
  reserves that are no longer in the vault.
- **Measured.** On the demo coin `0xb214a2c2…`: 1,169,463,467 octas (11.6946 APT) and
  150,346,018,513,320 base units (150.346M tokens) left the vault, and the venue's pair
  opened holding exactly those two numbers. The LP position, 419,313.93397 LP, landed at
  `0xdead` (tx `0x708d4b8a…`), and the vault holds 0 LP. Trades then ran both ways against
  the venue: 10,000 tokens sold for APT (`0xb57eefdb…`) and 1 APT bought tokens
  (`0x2ae1670f…`), which moved the pair to 12.6919 APT / 138.533M tokens.
- **The record.** Moves alone left the site blind: a handed-over coin's contract pool is
  empty, so its page showed nothing and its trade box would fail. `dex_venue.move` is the
  module that closes that gap (new module, compatible upgrade, tx `0x1c08c183…`). The
  launchpad calls `dex_venue::record(...)` in the same transaction that moves the pool,
  so the record and the move cannot disagree, and `handover_of(token)` answers which venue
  took a coin's pool, which pair it created, what moved, and where the LP position went.
  `dex_venue` names `launchpad` as its friend, so no friend list on an already-published
  module had to change and the write stays the launchpad's alone.
- **The site now knows.** Every surface reads one function,
  `venues.ts::fetchVenueFor(token, quoteMeta, quoteDecimals)`: the record first, then the
  venue's own pair list as the fallback for a handover that predates the record (the demo
  coin is exactly that case). The coin page shows the venue's reserves and price, quotes
  the trade from the venue's router with the venue's own fee, and sends the trade to
  `router::swap_entry` with the same floor semantics as the contract's buy and sell. The
  graduated board says "Liquidity on a public DEX" and shows the venue's numbers instead of
  a zeroed pool.
- **What is still open.** The venue address is a build-time named address: mainnet means
  picking the mainnet venue and vendoring its Move API, which is exactly what
  `contract/vendor/swap` is, plus setting `FA_DEX.mainnet` in `venues.ts`. The board's
  market-cap column still ranks a handed-over coin by the curve's frozen ceiling price
  rather than the venue's, which needs no schema change but was left alone deliberately:
  it would mean a venue read per graduated row on every board load.
