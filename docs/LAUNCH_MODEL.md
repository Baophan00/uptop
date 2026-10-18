# Uptop — the launch model

One page that defines what a launch is, what every number on screen means, and
where it comes from. Written so the whole thing can be forked: change the
constants in one Move block and the interface follows, because the interface
mirrors nothing.

---

## 1. What a launch is

A creator deploys a coin. Every coin is the same product with the same numbers —
there are no per-coin curve settings to get wrong, which is how the reference
launchpads work too. A coin is one `Coin` resource holding an `info` block, a
`curve` block and a reward block.

### Supply

| | Value | Notes |
|---|---|---|
| Total supply | 1,000,000,000 | 6 decimals. Minted once, at launch. |
| Sold by the curve | 800,000,000 (80%) | The only supply the public can buy on the curve. |
| Held back for the pool | 200,000,000 (20%) | Not for sale. Becomes the token side of the pool at graduation. |

The whole supply is minted at creation, into the vault, in one call. There is no
mint function afterwards — a buyer cannot dilute anyone, and a creator cannot
print more. A buy moves tokens out of the vault and a sell moves them back, so
the on-chain supply reads 1B from the first block.

(The testnet lineage deployed at `0x49059c6b…` predates this: it mints the
curve's tokens as they sell, and the pool's 200M at sell-out, so its supply grows
with each buy. The Mainnet package is the one described above.)

### The curve

Constant product, the same invariant Uniswap runs: `x · y = k`.

```
virtual_quote  = VIRTUAL_QUOTE_PER_DECADE × 10^quote_decimals   (at launch)
virtual_token  = VIRTUAL_TOKEN_INIT                             (at launch)
k              = virtual_quote × virtual_token

buy  : tokens_out = virtual_token − ceil(k / (virtual_quote + quote_in))
       virtual_quote += quote_in_net ;  virtual_token −= tokens_out
sell : quote_out  = virtual_quote − ceil(k / (virtual_token + tokens_in))
       virtual_quote −= quote_out    ;  virtual_token += tokens_in
```

Rounding is always `ceil` on the division, which always lands in the curve's
favour. A test replays a 200-step buy/sell loop to prove no sequence of trades
can extract value from the curve.

The virtual reserves are why the first buyer cannot take the whole supply for
nothing: only the *virtual* base moves the price at the start, and the real
quote only accumulates on top of it.

### Settings, and what they produce

| Constant | Value | Effect |
|---|---|---|
| `VIRTUAL_QUOTE_PER_DECADE` | 5 119 | Sets the opening market cap: a fresh coin opens near 5 119 units of the quote asset of market cap (≈ **4 770 APT**), and the curve's sell-out cost scales with it |
| `VIRTUAL_TOKEN_INIT` | 1.073B | Half of pump.fun's ratio: with 800M sold the curve has 2.73B × 10⁻⁶ left, so selling out costs ≈ 2.93 × the virtual quote (≈ **15 000,73 APT**) and ends near a **15.4×** market cap (≈ 73 690 APT) |
| `MAX_FEE_BPS` | 200 (2%) | The top of the creator's slider. Each coin stores its own `fee_bps` from 0 to this, chosen at launch and frozen |
| `PLATFORM_SHARE_BPS` | 3 000 (30% of the fee) | The platform's share, taken **inside** the coin's fee: `fee_bps × 30%`. A 2% coin pays the platform 0.60% of the trade, a 1% coin pays 0.30%, a 0% coin pays nothing |
| coin `fee_bps` | 0 to 200 | The coin's own total trade fee. The destination receives it minus the platform's capped share |
| `LAUNCH_FEE_OCTAS` | 50,000,000 (0.5 APT) | Flat fee for one successful creation, paid to the treasury. Not curve liquidity, not a trade fee, not a creator allocation |
| `TREASURY` | `@memelaunchpad` | Where the launch fee is paid; the same account the platform's trade fee is withdrawn to |
| `ANTI_SNIPE_T1_BPS` | 500 (+5%) | Extra on buys only, while the coin is 0 s old (total 6%) |
| `ANTI_SNIPE_T2_BPS` | 300 (+3%) | 1 s old (total 4%) |
| `ANTI_SNIPE_T3_BPS` | 100 (+1%) | 2 s old (total 2%). From 3 s on there is no surcharge (total 1%) |

Sells never carry the anti-snipe surcharge. The tier is selected from
`timestamp::now_seconds() - curve.created_at`, both chain-owned values; a
caller's timestamp is never trusted. `timestamp::now_seconds()` resolves to
whole seconds, so the tiers are defined on that integer and every boundary is
deterministic. The surcharge raises the cost of being the very first buyer;
it does not stop bots, Sybil wallets or front-running.

### Launch fee

Every successful `create_coin` pays a flat **0.5 APT** to `TREASURY`, charged
inside the same transaction as the creation and before any coin state exists:

```
coin::transfer<AptosCoin>(creator, TREASURY, LAUNCH_FEE_OCTAS);
```

- It is one leg to one recipient and is never booked as curve liquidity, as a
  trade fee or as a creator allocation, so `quote_raised` does not move when a
  coin is created.
- It is charged **exactly once per successful creation**: `create_coin` calls it
  once, and a second coin is a second fee.
- A creator who cannot cover it is rejected by the transfer itself
  (the framework's `EINSUFFICIENT_BALANCE`), and a Move abort reverts the whole
  transaction, so a failed creation never keeps the fee. `LaunchFeePaid` is
  emitted for accounting.
- The legacy `0x1::coin` API is used deliberately: APT is the native gas coin and
  its `CoinStore` is live for every account on this chain, and it is the only APT
  path a unit test can fund (the fungible-asset metadata at `@0xa` is created by
  genesis, and a unit-test VM runs none).

### Fee destination (chosen once, at launch)

The coin's share of the fee goes entirely to one destination, set by `mode`:

| mode | Destination | Notes |
|---|---|---|
| 0 | Creator | Claimed any time |
| 1 | Stakers of the coin | Paid in the quote asset. With no stakers the share accrues unclaimed. |
| 2 | Buyback & burn | Buys the coin and takes it out of supply: off the curve before graduation, out of the pool after it |

### Graduation: the curve becomes a pool

When the curve has sold its 800,000,000 tokens it is **sold out**, and the same
transaction that sells it out opens a **constant-product pool inside the contract**:
the quote the curve raised on one side, the 200,000,000 held back since creation
on the other.

- **Trading continues in both directions, forever.** Buys no longer stop at the
  threshold, and sells never did, so no holder is ever trapped and the raised quote
  keeps working.
- The pool **stores nothing of its own**: its quote side is the coin's
  `quote_raised` and its token side is the vault's balance for that coin. Both are
  state that already existed and that every trade keeps current, which is why this
  arrived as an upgrade at the same address with no new resource and no migration
  step.
- **There is no LP token.** The liquidity is contract state, exactly as the curve
  was, so there is no position to withdraw and no rug that was not possible before.
- A sell after graduation **adds the tokens to the pool** rather than burning them,
  so supply is fixed at the full billion and what moves is where the tokens sit.
- Neither reserve can be taken entirely, by a buy or by a sell, so the pool always
  has a price for the next trade.
- The handover is close, not a cliff: the pool opens about **1.8%** above the price
  the curve stopped at, because the curve's parameters make the raise and the
  held-back allocation worth the same at the closing price.

An **external** DEX is not the target, and could not be today: no Aptos DEX on
testnet takes a fungible asset as a pair, so there is nowhere to send the liquidity.
`DEX_MIGRATION_OPTIONS.md` holds that evidence and the trade-off it implies — an
in-contract pool trades on this site only, where a pool on a public venue would be
reachable by every aggregator. `Emojicoin` uses the same in-contract design and
Panora does route to it, so the door is not permanently closed.

### Quote assets

`quote = 1` is APT; `quote = 2` is a fungible asset (USDC on testnet) plus its
metadata address. The curve, the fee split and the display all take the quote
asset's decimals, so a USDC coin works identically with 6 decimals instead of 8.

---

## 2. What the interface shows, and where each number comes from

The rule that keeps the interface honest: **one authoritative source per field,
named here, with a defined fallback.** A number is never invented, and a field
that cannot be read says so instead of showing a zero.

| Field | Source | Fallback |
|---|---|---|
| Name, symbol, icon, description, socials, creator, quote asset, created_at | `coin_info(coin)` view | — |
| Price, volume, trade count, quote raised, tokens sold, fee destination, staked totals | `coin_curve(coin)` view | — |
| Curve reserves at launch (`vq0`, `vt0`, curve/pool allocation, sold-out flag) | `curve_params(coin)` view | — |
| Owner's APT / USDC / token balance (drives 10 / 25 / 75 / Max) | fullnode views: `0x1::coin::balance`, `0x1::primary_fungible_store::balance` | indexer balances |
| Market cap (USD) | price × 1B supply × **APT/USD** | — |
| Curve progress | `tokens_sold / 800,000,000` | — |
| Contract address | the coin's own address | — |
| Trade list (side, trader, amount, price, age) | **on-chain trade log** | indexer `fungible_asset_activities` |
| Holders and holder count | **on-chain holder table** | indexer `current_fungible_asset_balances` |
| Chart (market-cap line; 1m / 5m / 15m / 1h / 4h) | **on-chain trade log** replayed through the curve | indexer activities + replay |
| APT/USD | CoinGecko → Binance → OKX → Coinbase, cached 60s | last known (0.81) |

### Why the indexer is not the primary source

The hosted Aptos Indexer answers an anonymous dapp with HTTP **429** once its
budget is spent — `25000 compute units per 300 seconds window, per IP`. Every
field read from it therefore blinks: present, then empty, then present. That is
what made the balance fall to zero (dead percentage buttons), the trade list
empty, the holders list empty and the chart blank, at random.

**The node rate-limits the same way.** This is the part that is easy to miss:
`POST https://fullnode.testnet.aptoslabs.com/v1/view` also answers 429 —
`Per anonymous IP per origin rate limit exceeded. Limit: 25000 compute units per
300 seconds window` — and that budget is shared across **every** call the page
makes, not per endpoint and not per visitor. A page that reads ten views per
refresh and refreshes on a timer spends the whole budget, and then every read
fails at the same moment: the coin, the chart, the holders and the balances all
go dark together. That shared failure is why they looked like four separate
intermittent bugs.

Three rules follow, and they are the reason the interface is built this way:

1. **Read as few times as possible.** One aggregate call beats ten small ones.
   `coin_page(token, holder_limit, trade_limit)` returns the coin's info, curve,
   curve params, holders and recent trades in a single call; `wallet_page(owner,
   metas)` returns the owner's APT balance and every asset balance in a single
   call. A whole trade page is therefore 2–3 calls, not ten.
2. **Cache hard and poll slowly.** Reads are cached for 30s and the page polls
   on that order, not on a per-second timer.
3. **Never let a failed read look like an answer.** A rejected call is not
   "this coin does not exist" and not "nobody holds this coin". Each read settles
   on its own, a failure keeps the last good value on screen, and the interface
   says it cannot reach the node rather than inventing an empty result.

So the two fields the indexer alone could answer — the trade log and the holders
— move **on-chain**, into the coin's own index (see below). The interface then
reads every number it shows from the node. The indexer is kept as a fallback for
coins that predate the on-chain index, and when it is rate limited the interface
says so instead of pretending there is no data.

An **API key** lifts the anonymous budget entirely — the 429 body says as much:
*"If you are the developer of this dapp, please start using API keys."* Set
`NEXT_PUBLIC_APTOS_INDEXER_KEY` and every read is made against your own budget
instead of a shared anonymous one. The interface is built to stay inside the
anonymous budget, so the key is an optimisation, not a requirement.

### The on-chain index

Written by the same `buy` and `sell` that move the money, so it cannot drift:

- `holders: Table<address, u64>` and `holder_count` — updated on every trade.
- `trades: vector<TradeRow>` — a bounded ring buffer of the most recent trades,
  each holding side, trader, token amount, quote amount, price and timestamp.

Views: `holder_count(coin)`, `holders_page(coin, start, limit)`,
`recent_trades(coin, limit)`.

---

## 3. Fork checklist

1. Deploy the Move package to a **normal account you hold the key for**. Do NOT
   use `create-resource-account-and-publish-package`: the CLI rotates that
   account's key to zero at publish, which makes the package permanently
   immutable (`EMODULE_MISSING` on any later upgrade).
2. Change the constants in the one block at the top of `launchpad.move` — supply
   split, virtual reserve, fees, snipe window. Nothing in the frontend mirrors
   them; it reads them back from the views.
3. Point the frontend at the package: `CONTRACT_ADDRESS` and `LAUNCHPAD_MODULE`
   in `src/lib/config.ts`.
4. Optionally set `NEXT_PUBLIC_APTOS_INDEXER_KEY` to lift the anonymous indexer
   limit for the fallback paths.
5. Nothing else. The interface has no launch parameters of its own.
