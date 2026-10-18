> **LỖI THỜI (2026-10-15):** viết trước khi chốt burn LP khi tốt nghiệp (bỏ `recall_from_thala`)
> và trước khi bỏ phí integrator 0,2%. Bản đúng để làm theo: `docs/MAINNET_RUNBOOK.md`.

# Lumo — PHASE 0: Project Audit

Date: 2026-10-10
Auditor: Hermes Agent
Repo root: `/Users/baophan/aptos-memelaunchpad`
Network: **Testnet only** (no Mainnet deployment exists)

---

## 1. What actually exists (verified, not assumed)

### Toolchain
| Item | Value | Note |
|---|---|---|
| aptos CLI | 7.10.2 | `--profile` unsupported for `compile`; use `--named-addresses` |
| Package name | `memelaunchpad` | `Move.toml` |
| Framework rev | `aptos-framework-v1.9.0` | pinned in `Move.toml` |
| `aptos move compile` | **PASS** | emits all 8 modules |
| `aptos move test` | **13/13 PASS** | but only covers `bonding_curve` + `token_factory` |

### Deployed state (Testnet, `0x6f3d2cd54e39df2eb71b845fe29610ea1d446efdb75f8971332ed9937b197069`)
| Item | Value |
|---|---|
| Modules published | 8/8 (`launchpad`, `token_factory`, `bonding_curve`, `dex_migration`, `lp_rewards`, `limit_orders`, `onchain_chat`, `staking`) |
| Deployer balance (`mlpad`) | **19.705 APT** — enough to publish |
| Secondary profile (`testnet`) | 0 APT |
| `Launchpad` resource | exists, `order: []`, `protocol_fees: "0"` |
| **Tokens created on-chain** | **ZERO** — no token has ever been created via `create_coin` |
| On-chain `launchpad` bytecode | 5954 bytes, sha256 `064ff2fb…` |
| Local build of `sources/launchpad.move` | 5417 bytes, sha256 `505cd520…` |

**→ The published module was NOT built from the current source.** Any fix to `sources/*.move` is inert until republished.

### Frontend
| Item | Value |
|---|---|
| Stack | Next.js 16.4, React 19.3, Tailwind 4, TS 5 |
| `@aptos-labs/ts-sdk` | **1.39.0 installed, latest is 7.5.0** — 6 major versions behind |
| `@aptos-labs/wallet-adapter-react` | 8.3.3 (current) |
| `npm run build` | **PASS**, 11 routes, all static-prerendered |
| Deployed | https://lumo-meme.surge.sh (HTTP 200) |
| `USE_MOCK` | `false` |
| Live wiring | `create/page.tsx` + `token/page.tsx` → `lib/launchpad.ts` → **`launchpad` module** ✅ |
| Listing/token data | `lib/data.ts` → `launchpad::all_coin_info` / `all_coin_curves` ✅ |

**Correction to an earlier hypothesis:** `TradePanel.tsx` + `lib/contract.ts` route to the *legacy* `token_factory` module, but **`TradePanel.tsx` is never imported by any page and never calls the contract** (it only invokes an optional `onTrade` prop that no caller supplies). `ChatPanel.tsx` likewise uses `contract.ts`. So the legacy path is **dead code**, not the live break. The live buy/sell path does go to `launchpad`.

---

## 2. Why the product does not work end-to-end

The live path is wired to the right module, and that module compiles — but the module's economics are wrong in ways that break the core flows. Full detail in `docs/SECURITY.md`. Summary:

- **L-01 (Critical)** buy prices at *spot*, sell refunds the *integral* → the two are inconsistent; a buy can be unsellable (`assert(gross <= apt_raised)` reverts), and value leaks across pooled buyers.
- **L-02 (Critical)** `protocol_fees` accrues with **no withdrawal function** → platform revenue is permanently unrecoverable.
- **L-03 (Critical)** `CurveCompleted` sets `migrated = true`, which blocks `buy` and `sell` — but `dex_migration` is **never called**. Graduating a token permanently bricks it and strands the raised APT.
- **L-04 (Critical)** `quote = QUOTE_USDC` is accepted and stored, but `buy`/`sell` hardcode `AptosCoin`. A "USDC" token silently trades in APT.
- **L-05 (High)** `creator_fee_bps` may be up to 10000, taking the whole fee; protocol can earn 0. Frontend advertises a 2% 3-way split (`FEE_MODES`: BB/Staking/Balanced/Custom) that the contract does not implement.
- **L-06 (High)** `trader_count` is written once (as 0) and never incremented → every token displays a fabricated "0 traders".
- **L-07 (High)** Anti-snipe surcharge raises the fee to 6% for the first 300s; the UI never discloses it.

---

## 3. Risk register

| ID | Severity | Area | Issue | Status |
|---|---|---|---|---|
| L-01 | Critical | Contract | buy/sell price inconsistency | open |
| L-02 | Critical | Contract | no protocol fee withdrawal | open |
| L-03 | Critical | Contract | fake migration bricks token | open |
| L-04 | Critical | Contract | USDC quote is non-functional | open |
| L-05 | High | Economics/UI | fee model mismatch contract vs UI | open |
| L-06 | High | Contract/UI | trader_count never increments | open |
| L-07 | High | UI | undisclosed 6% anti-snipe fee | open |
| L-08 | High | Process | no VCS on this project (git toplevel = `$HOME`) | open |
| L-09 | Medium | Contract | `coin_info`/`coin_curve` abort on unknown token | open |
| L-10 | Medium | Contract | zero tests on the `launchpad` module | open |
| L-11 | Medium | Deps | `@aptos-labs/ts-sdk` 1.39.0 (latest 7.5.0) | open |
| L-12 | Medium | Dead code | `TradePanel.tsx`, `lib/contract.ts`, `ChatPanel.tsx` legacy path | open |
| L-13 | Low | Docs | no `docs/` set as required by the master prompt | this file |

---

## 4. Architectural decision: one registry, not two

Two registries coexist: `token_factory` (legacy, own Registry/Vault/Curve) and `launchpad` (current, richer metadata, batch views, dev-buy). The frontend reads and writes **`launchpad` only**.

**Decision: `launchpad` is the canonical module.** `token_factory` becomes legacy-frozen and is removed from the frontend entirely (L-12). No new tokens will ever be created in `token_factory`.

---

## 5. Status after PHASE 1–3 (2026-10-10)

Done and verified on Testnet:

- All defects in the register fixed; 33/33 Move unit tests pass, the tests call
  the module rather than re-implementing its maths.
- `launchpad_v2` deployed in the same package at the same address — a
  compatible upgrade, confirmed by checking that `init_module` ran for the
  newly added module (`Launchpad`, `FeeTreasury`, `Vault` all exist).
- Three-way fee split (creator 50 / platform 30 / holders 20) and a staker
  reward pool, verified against the accumulator formula on chain.
- Multi-quote: APT and real Circle USDC coins both run buy → sell → creator
  claim → protocol withdraw, each reconciled exactly.
- Frontend rewired to `launchpad_v2`, quote-aware decimals, staking UI, and the
  fee copy corrected (1% total, 6% on buys in the opening window).

Still open:

- **No price history.** The contract emits a price per trade but the hosted
  indexer removed its `events` table, so a real series needs a custom indexer.
  The chart says so; it does not invent candles. See `docs/API_AND_DATA.md`.
- **No DEX migration.** Crossing 1,000 quote units closes buys; sells stay open
  so nothing is stranded. `dex_migration` is not wired to the curve.
- **Create form not exercised in a browser** — it is wallet-gated and no Aptos
  wallet is installed in the test environment. It type-checks and builds.
- **Unreviewed modules**: `dex_migration`, `lp_rewards`, `staking`,
  `limit_orders`, `onchain_chat`, `token_factory`. `limit_orders` and
  `lp_rewards` are not reachable from the UI and remain legacy.
- **No version control for this project** (L-08) and nothing tested with real
  funds. Not audited.

## 6. Next

1. Custom indexer for `CoinBought` / `CoinSold` → real candles.
2. Wire real DEX migration at graduation.
3. Init a repo for this project.

