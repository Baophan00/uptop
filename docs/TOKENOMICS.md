> **LỖI THỜI (2026-10-15):** viết trước khi chốt burn LP khi tốt nghiệp (bỏ `recall_from_thala`)
> và trước khi bỏ phí integrator 0,2%. Bản đúng để làm theo: `docs/MAINNET_RUNBOOK.md`.

# Uptop — Tokenomics

Module: `memelaunchpad::launchpad` @ `0xe18a0477a59951b1b4d13c7ab855f9505caa1f4cd9e410342154190b316909a2` (Aptos **Testnet**, chain 2)

---

## Launch fee: a flat 0.5 APT per successful creation

`create_coin` charges **0.5 APT** (`LAUNCH_FEE_OCTAS = 50_000_000`) in the same
transaction that creates the coin, and pays it to `TREASURY` = the module
account `0xe18a0477…`.

| | |
|---|---|
| Amount | 0.5 APT, flat, whatever the coin is quoted in |
| Charged | once per successful creation, inside `create_coin`, before any coin state exists |
| Recipient | `@memelaunchpad` (the treasury the platform's trade fee also goes to) |
| On failure | nothing is kept: a Move abort reverts the transfer with the rest of the transaction |
| Not mixed with | curve liquidity, trade fees, creator allocations, or the optional dev buy |
| API | `coin::transfer<AptosCoin>` — the legacy coin path, verified live for every account on this chain |

---

## Trade fee: set per coin by its creator, 0% to 2%

Every coin carries its **own** total trade fee, chosen by whoever created it from
a slider of **0% to 2%** and frozen in the coin. It is charged on the gross
amount, on a buy and on a sell alike.

| Slice | Rate | Who takes it |
|---|---|---|
| Platform | **min(0.3%, the coin's fee)** | the deployer, accrued per quote asset |
| Coin | the remainder | the destination the creator picked |

`MAX_FEE_BPS = 200`, `PLATFORM_FEE_BPS = 30` (the cap), and the coin's own
`fee_bps` is stored on the coin. Anyone can verify a coin with
`fee_model(token)`, which returns `(total, platform, destination)`, or
`fee_parts(traded, total_bps)` for an exact split of one trade.

**A coin at 0% pays the platform nothing.** The platform's share is taken inside
the coin's fee, never on top of it, and it can never exceed the coin's own fee:
a coin charging 0.2% hands the platform that whole 0.2% and its destination gets
nothing.

### Anti-snipe surcharge: buys only, declining

| Age of the coin | Extra buy fee | A 1% coin's total buy fee |
|---|---|---|
| 0 s | 5% | 6% |
| 1 s | 3% | 4% |
| 2 s | 1% | 2% |
| 3 s and later | 0% | 1% |

Age is `timestamp::now_seconds() - curve.created_at`, both on-chain values; a
caller's timestamp is never trusted. Sells are never charged it. The schedule is
exposed as `anti_snipe_bps_for(age_secs)`. A coin created at 0% still carries the
surcharge for its first three seconds, because an opening priced at nothing is
the easiest thing on the platform to snipe.

### Where the coin's share goes

The creator picks one of three destinations at launch, and it cannot change:

| Mode | Value | Destination |
|---|---|---|
| Creator | 0 | the creator, accrued per coin, claimed from the coin page |
| Holders | 1 | wallets that **stake** the coin, split by stake, paid in the quote asset |
| Buyback & burn | 2 | a reserve that buys the coin off its own curve and takes those tokens out of supply |

**Mode 1 needs stakers.** With nobody staked there is no fair recipient, so the
share is routed to the platform and counted in `RewardState.diverted_to_platform`
so the deviation is visible on chain. That is why the interface has to offer
staking: without it a Holders coin would always pay the platform.

**Mode 2 after graduation buys from the pool.** Once a curve has sold out there is
nothing left on the curve to buy, so the reserve is spent against the pool that
curve left behind: it takes tokens out of the pool and burns them, which raises the
price and lowers supply while the quote itself stays in the vault as pool backing.
A reserve too small to buy anything stays in the reserve and is spent later.

### Buyback and burn

Mode 2 accumulates its share on the coin itself. Anyone may call
`launchpad::execute_buyback(token)` — the caller pays only gas.

Before graduation it buys the coin off its own curve at the curve's own price, and
those tokens are burned out of the vault's curve allocation, so they leave supply
for good.
Measured on testnet: a reserve of 3,500,000 octas removed 8,000,000 base units
(8 tokens) from supply and pushed the price from 431,000 to 439,000.

After graduation it buys from the pool instead, and burns what it buys. The same two
effects hold — the price rises and the supply falls — and the quote does not move:
it was already in the vault, and it becomes pool liquidity rather than a claim set
aside.

## Graduation: the curve becomes a pool

The curve sells exactly 800,000,000 of the billion supply; the other 200,000,000 was
never for sale and has been sitting in the vault since creation, which is why the
curve selling out is what opens the pool with it. The
same transaction then opens a **constant-product pool inside the contract** on the
quote the curve raised and those held-back tokens.

- Trading continues in **both directions**, forever, at the same fee model.
- The pool **stores nothing of its own**: its quote side is the coin's
  `quote_raised` and its token side is the vault's balance for that coin. Both are
  state that already existed and that every trade keeps current, which is why this
  needed no new resource, no new field, and no initialisation step.
- **There is no LP token**, so no position exists that could be withdrawn. The
  liquidity is contract state, exactly as the curve was.
- A sell after graduation **puts the tokens into the pool** rather than burning
  them, because a pool needs both sides to keep pricing. Supply is fixed at the
  full billion from that point; what moves is where the tokens sit.
- Neither reserve can be taken entirely, by a buy or by a sell, so there is always a
  price for the next trade.

The handover is close, not a cliff: a pool funded with exactly the raise and the
held-back supply opens about **1.8%** above the price the curve stopped at, because
the curve's parameters make those two amounts worth the same at the closing price.

Evidence, the venue comparison behind choosing an in-contract pool over an external
DEX, and what is still unexercised on chain are in `DEX_MIGRATION_OPTIONS.md`.

### Why a separate module

The package upgrade policy is `compatible`, which forbids adding a field to the
`Coin` struct, so the mode cannot live inside the coin. `fee_mode` holds a new
resource with two tables keyed by token address. Same reasoning as the
`launchpad_v2` module itself.

---

## Legacy: the original three-way split

Kept for history. **No longer what the contract does.**

Every buy and sell paid `TRADE_FEE_BPS = 100` (1%) of the trade size. It was
fixed in the contract, not per coin, and it was charged in the coin's **quote
asset** — never in the meme token itself.

| Destination | Share | BPS | Where it goes |
|---|---|---|---|
| Creator | 50% of the fee | 5000 | accrued per coin, `claim_creator_fees` |
| Platform | 30% of the fee | 3000 | accrued per quote asset, `withdraw_protocol_fees` |
| Holders | 20% of the fee | 2000 | per-coin reward pool, earned by staking |

The holder share absorbs the rounding, so the three parts always add back to
the exact fee — no dust is lost. Verified by a test that walks every fee from
0 to 2000.

Worked example on a 1 APT trade (1 APT = 100,000,000 octas):

| | Amount |
|---|---|
| fee | 1,000,000 octas (0.010 APT) |
| creator | 500,000 octas (0.005 APT) |
| platform | 300,000 octas (0.003 APT) |
| holders | 200,000 octas (0.002 APT) |

### Opening window

For the first 300 seconds after creation, buys pay an extra
`ANTI_SNIPE_FEE_BPS = 500`, so the effective buy fee is **6%**. Sells are never
surcharged. This must be stated in the UI as 6%, not 5%.

## How holders earn

Holders **stake the meme token** (`stake`) and earn the coin's quote asset.
The reward pool uses a per-coin accumulator (`acc_per_share`, scaled by
`ACC_SCALE = 1e12`), so a staker's entitlement is fixed at the moment each fee
arrives and does not depend on when they claim.

- `stake` / `unstake` — lock or release the token; the vault custodies it
- `claim_rewards` — pay out the accumulated quote asset
- `position_info(user, token)` — stake and pending reward, for the UI

This is the same opt-in model nad.fun calls "Dividend". Nothing is airdropped
to every holder: that needs a holder registry and does not scale.

### Undeclared case: nobody is staked

When a holder fee arrives and `total_staked == 0`, there is no fair recipient.
The backlog would go to whoever stakes first (snipable), and leaving it
unassigned strands it. **That share is routed to the platform instead**, and
`diverted_to_platform` records exactly how much. The UI must not claim 20% to
holders for a coin with no stakers — read `diverted_to_platform`.

## Quote assets

A coin is quoted in APT or in a fungible asset, declared at creation and fixed
forever. APT is addressed as its FA metadata object `0xa`, so both paths run
through the same `primary_fungible_store` code — there is no per-asset
special case. Protocol fees are held **separately per quote asset** so APT and
USDC are never mixed.

A QUOTE_FA coin must pass a real, primary-store-enabled FA.

USDC is issued by **Circle**, not by Aptos; Aptos is one of many chains Circle
deploys it to natively (no bridge). Addresses, verified against Circle's docs:

| Network | USDC FA metadata object |
|---|---|
| Aptos Testnet | `0x69091fbab5f7d635ee7ac5098cf0c1efbe31d68fec0f2cd565e8d168daf52832` |
| Aptos Mainnet | `0xbae207659db88bea0cbead6da0ed00aac12edcdda169e591cd41c94180b46f3b` |

The testnet object carries `project_uri = https://circle.com/usdc` and the
`DeriveRefPod` that primary-store transfers require. **Testnet USDC has exactly
one source — Circle's faucet** (`faucet.circle.com`, 20 USDC per address per
chain every 2 hours, behind reCAPTCHA). The Aptos faucet issues APT only.

## Bonding curve

Linear: `price = intercept + slope * (supply / 1e6)`, in quote base units per
whole token.

- Buy: cost is the **integral** over the slice, so `tokens_out_for_quote` is
  the exact integer inverse of `quote_in_for_tokens`.
- Sell: `quote_out_for_tokens` mirrors the same integral.
- Consequence: a buy/sell round trip returns exactly what was paid, minus the
  two fees. It cannot mint value out of the curve. (The published `launchpad`
  module got this wrong: it priced buys at the spot price and refunded sells
  through the integral, a `m·w²/2` leak.)

`MIGRATION_THRESHOLD = 100,000,000,000` quote base units (1,000 APT / 1,000
USDC). Crossing it stops buys. **Sells never stop** — a holder can always exit,
and the raised quote is never stranded. Real DEX migration is still not
implemented; the curve simply closes.

## What is not implemented

- DEX migration after graduation (`dex_migration` is not wired to the curve)
- Buyback-and-burn
- Choosing the split per coin (the 50/30/20 is a protocol constant)
- Mainnet deployment

## Measured against the platforms we studied

| Platform | Total fee | Split |
|---|---|---|
| genius.fun | 2% | foundation 1% / platform 0.5% / creator 0.25% / buyback+burn 0.25% |
| pons v2 | 1% | pons 0.30% / creator-side 0.70% |
| nad.fun | 1% | creator-allocated across Creator / Buyback&Burn / LP / Dividend |
| popularsui | 1% | creator 0.50% / platform 0.30% / season 0.10% / basket 0.10% |
| **Lumo** | **1%** | **creator 0.50% / platform 0.30% / holders 0.20%** |

Lumo's 1% total and its creator share sit in line with pons, nad.fun and
popularsui. Only genius.fun charges more (2%), and it is a fork of pons v2.
The difference is that Lumo fixes the split as a constant instead of letting
each creator allocate it.
