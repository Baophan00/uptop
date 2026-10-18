# Lumo — API and data layer

## Endpoints in use

| Purpose | Source | Notes |
|---|---|---|
| Current chain state (coins, curves, positions, split) | Fullnode REST `/v1/view` via `@aptos-labs/ts-sdk` | Free, no key. Batched where possible. |
| Transaction submission | Wallet adapter → fullnode | The frontend never holds a key. |
| Trade activity, holdings, history | Indexer GraphQL `https://api.testnet.aptoslabs.com/v1/graphql` | Free, no key. Rate-limited and best-effort. |

Network is a single constant in `src/lib/config.ts`. Switching to mainnet is
one value plus the per-network USDC address — nothing else in the app hard-codes
an address.

## Read paths

- **Coin list** — `coins_page` + `curves_page`: 2 RPC calls total, no N+1.
- **Coin detail** — `coin_info` + `coin_curve`: 2 calls.
- **Wallet position** — `position_info(user, token)`: 1 call, granted on load.

### Why the batch views are typed

The first batch views (`all_coin_info`, `all_coin_curves`) returned a flat
`vector<vector<u8>>` of BCS blobs. A client has to chunk it by field count and
BCS-decode each blob, and the shipped frontend got it wrong — it read the
creator address into the token slot, shifting every row by one, so the list
showed wallet addresses where names belonged. With zero coins on chain nobody
noticed.

`coins_page` / `curves_page` return **parallel typed vectors**, all the same
length and positionally aligned. The REST layer returns each as a real array,
so there is nothing to decode and no row to shift. The old blob views are kept
only so an existing client does not break, and are marked deprecated in the
Move source.

One quirk worth knowing: the REST layer serialises `vector<u8>` as a **hex
string**, not an array. The quote-asset ids come back as `0x010202` and are
split in `hexBytesToNumbers`.

## Known gap: no price history

The chart on the token page cannot be built from any available source.

- The contract emits `CoinBought` / `CoinSold` with `new_price`, `token_amount`,
  `quote_amount` and `timestamp` on every trade. That is exactly the data a
  candle needs.
- The hosted Aptos indexer **removed its `events` table** (`Request for
  Deprecated Resource: events`), so those events are not queryable there.
- `fungible_asset_activities` rows carry `amount` but **no price**.
- The fullnode exposes events only per transaction
  (`/transactions/by_version/{v}`), which means one HTTP request per trade.

So the chart renders an explicit empty state that explains the gap. It does
**not** synthesise candles, and the trade list drops non-trade FA rows rather
than labelling a transfer as a trade.

### The fix

A small custom indexer that watches `launchpad_v2` events and writes
`(token, price, token_amount, quote_amount, timestamp)` rows, then one GraphQL
query per coin. That is the documented case for adding a service: the hosted
sources genuinely cannot expose these events. Until it exists, no price series
should be claimed.

## Refresh behaviour

The coin page re-reads chain state every 20 s and after every confirmed
transaction. This is polling, not realtime — expect up to a 20 s lag, or
sub-second after your own transaction. There is an in-process TTL cache in
`lib/view.ts` (4-8 s per view) so a page load does not stampede the RPC.

## Costs

Everything in use today is free and keyless. The realistic escalation is the
custom indexer above (a scheduled process with its own DB), which is the only
paid-shaped component this design implies.
