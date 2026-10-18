# Uptop

A meme coin launchpad on Aptos. Anyone can launch a coin in one transaction: it opens
on a bonding curve, trades immediately, and graduates into a real pool once the curve
sells out. Every number the app shows — price, market cap, holders, fees, graduation
progress — is read from the chain, never estimated in the browser.

Live on Aptos testnet: **https://uptop.fun**

## What it does

- **Launch.** One transaction creates the coin, names it, sets its socials, and picks a
  creator fee between 0% and 2%. The fee is fixed into the coin at creation; it cannot
  be changed later.
- **Trade.** Buys and sells run against a bonding curve held by the contract. The price
  is a function of the supply sold, so slippage is the curve, not a quote from a server.
- **Graduate.** When the curve sells out, the raised quote and the reserve tokens become
  a pool and trading continues in both directions. On testnet the pool is held inside
  the platform; the Mainnet build hands the liquidity to ThalaSwap V2 so aggregators can
  route it.
- **Fee destinations.** A creator chooses where their share goes: themselves, the coin's
  holders, or a buyback that buys the coin back and burns it. The platform takes 30% of
  the coin's fee, and the remaining 70% follows that choice.
- **Read everything on chain.** Coins, curves, pools, holders, trades, fees and lifetime
  totals are exposed as view functions. The web app calls them directly; there is no
  backend, no database, and no cached copy that can drift from the chain.

## Repository layout

```
contract-testnet-v3/     Move package currently deployed on Aptos testnet
  sources/
    launchpad.move       Coins, bonding curve, trading, fees, pools, graduation
    quote_registry.move  Which assets a coin can be quoted in, read from the chain
    dex_venue.move       Handover of a graduated coin's liquidity to an external DEX
    venue_book.move      The venue a coin was handed to, and its pool address
    onchain_chat.move    Per-coin chat stored on chain
    profile.move         Creator profiles
  tests/                 Move unit tests for the launchpad and profiles
contract-mainnet/        Mainnet build (ThalaSwap V2 graduation); not deployed yet
frontend/                Next.js web app served at uptop.fun
docs/                    Product, security, audit and operational notes
scripts/                 Operational helpers
```

## Contracts

Deployed testnet package:
`0xdc2f9c69c2c5b17089471cef62c21abc8f51fcc28fe513fa6ecf18867e71376e`

The package is published with an additive-only upgrade policy: a function can be added,
an existing signature cannot change. That is why new reads arrive as new views
(`fee_modes`, `recent_trades_batch`) rather than as changes to the ones already in use.

Reads the app relies on include:

- `coins_page`, `curves_page` — the whole board in two calls, with positionally aligned
  vectors so a row can never shift.
- `fee_modes`, `recent_trades_batch` — the per-row fee tag and 24h change for a whole
  page in one call each.
- `coin_info`, `coin_curve`, `fee_model`, `pool_reserves_of`, `pool_price` — one coin's
  own state.
- `holder_count`, `holders_page`, `recent_trades` — holders and fills.
- `sellout_quote_for`, `migration_threshold`, `venue_pending` — graduation.

### Build and test the contracts

```bash
aptos move test \
  --package-dir contract-testnet-v3 \
  --named-addresses memelaunchpad=0xdc2f9c69c2c5b17089471cef62c21abc8f51fcc28fe513fa6ecf18867e71376e,thalaswap_v2=0xdc2f9c69c2c5b17089471cef62c21abc8f51fcc28fe513fa6ecf18867e71376e
```

The suite runs 106 tests covering curve math, fee splits, buybacks, staking, graduation,
the trade log's ring buffer, and the access-control paths.

## Web app

Next.js 16 (App Router), React 19, Tailwind CSS 4, `@aptos-labs/ts-sdk`, the Aptos wallet
adapter (any AIP-62 wallet — Petra, OKX and others), and `lightweight-charts` 5.

Routes: `/` home, `/tokens` board, `/hot-new`, `/migrated`, `/token?address=…` coin page,
`/create` launch form, `/dashboard`, `/creator`, `/stats`, `/chat`, `/callouts`, `/terms`.

Reads go through `src/lib/view.ts` (plain `POST /v1/view` against the node, cached and
de-duplicated in the browser) and `src/lib/indexer.ts` (GraphQL indexer, rate-limit aware
with an exponential cooldown). An API key, when configured, lifts the node's anonymous
per-IP budget; if the key is ever refused the app retires it for the session and keeps
reading anonymously instead of going blank.

```bash
cd frontend
npm install
npm run dev        # development
npm run build      # static build to out/
npm test           # unit tests (node --test)
```

`frontend/.env.local` holds the build-time configuration:

```
NEXT_PUBLIC_CONTRACT_ADDRESS=0x…      # package address the build reads
NEXT_PUBLIC_APTOS_INDEXER_KEY=…       # optional; lifts anonymous rate limits
```

`NEXT_PUBLIC_*` values are baked into the bundle at build time, so a change needs a
rebuild and a redeploy.

## Tests

- Move: 106 tests, `aptos move test` (command above).
- Web: `npm test` in `frontend/` for the curve, fee and decoding helpers.

## Documentation

`docs/` holds the product and operational material: the launch model, fee and privilege
design, graduation and DEX migration options, the audit report and its baseline, a
mainnet runbook and a publish checklist.

## Security

See [SECURITY.md](SECURITY.md). No key material is part of this repository; the deployed
web app carries a client-side key only for rate limits, and the contract holds no
upgrade rights beyond the additive policy described above.

## License

Apache License 2.0 — see [LICENSE](LICENSE).
