# Aptos Meme Launchpad

A meme coin launchpad on Aptos, inspired by popularsui.xyz but with Aptos brand identity — warm, editorial, technical.

## Architecture

```
aptos-memelaunchpad/
├── contracts/
│   ├── Move.toml
│   ├── sources/
│   │   ├── token_factory.move    # Create meme coins, bonding curve buy/sell
│   │   ├── bonding_curve.move    # Pure curve math library
│   │   ├── dex_migration.move    # Auto-migrate to Liquidswap/Thala
│   │   ├── lp_rewards.move       # LP fee rewards
│   │   └── onchain_chat.move     # On-chain chat per token
│   └── tests/
│       ├── bonding_curve_test.move
│       └── token_factory_test.move
├── frontend/
│   ├── src/
│   │   ├── app/
│   │   │   ├── layout.tsx         # Root layout with wallet provider
│   │   │   ├── page.tsx           # Home — trending tokens
│   │   │   ├── create/page.tsx    # Launch token
│   │   │   ├── dashboard/page.tsx # User dashboard
│   │   │   └── token/[address]/page.tsx  # Token detail (chart, trade, chat)
│   │   ├── lib/
│   │   │   └── aptos.tsx          # Petra wallet integration
│   │   └── app/globals.css        # Aptos brand theme
│   └── package.json
└── README.md
```

## Design System

- **Colors**: Terracotta `#E07A5F`, Sand `#F4F1DE`, Sage `#81B29A`, Ink `#3D405B`
- **Typography**: Serif (Georgia) for headings, Monospace for data
- **Layout**: Editorial, thin 1px lines, generous whitespace
- **Motif**: Aptos wave pattern

## Smart Contracts

### token_factory.move
- `create_token()` — Create meme coin with emoji pair, name, description
- `buy_tokens()` — Buy along bonding curve
- `sell_tokens()` — Sell back to curve
- Auto-migration when threshold reached

### bonding_curve.move
- Pure math library for linear bonding curve
- `price_at(supply)` = intercept + slope × supply
- Slippage protection
- Migration progress tracking

### dex_migration.move
- Migrate to Liquidswap or Thala when curve complete
- LP token management
- Initial liquidity provision

### lp_rewards.move
- 0.3% trading fee distributed to LPs
- Proportional rewards based on LP token holdings
- Claim rewards anytime

### onchain_chat.move
- Messages as Aptos transactions
- 280 char limit, 5s rate limit
- Indexed by events

## Local Development

### Prerequisites
- [Aptos CLI](https://aptos.dev/build/cli) (v7.10.2+)
- [Node.js](https://nodejs.org/) (v18+)
- [Petra Wallet](https://petra.app/) browser extension

### Move Contracts

```bash
cd contracts

# Compile
aptos move compile

# Run tests
aptos move test

# Publish (testnet)
aptos move publish --profile testnet

# Run tests with coverage
aptos move test --coverage
```

### Frontend

```bash
cd frontend

# Install dependencies
npm install

# Run dev server
npm run dev

# Build for production
npm run build
```

Open [http://localhost:3000](http://localhost:3000)

## Deployment

### Testnet

1. **Get testnet APT** from [faucet](https://aptos.dev/network/faucet)

2. **Publish contracts**:
```bash
cd contracts
aptos move publish --profile testnet
```

3. **Update contract address** in `frontend/src/lib/aptos.tsx`

4. **Deploy frontend** to Vercel:
```bash
cd frontend
vercel --prod
```

### Mainnet

1. **Fund mainnet account** with APT for gas

2. **Publish contracts**:
```bash
cd contracts
aptos move publish --profile mainnet
```

3. **Verify contracts** on [Aptos Explorer](https://explorer.aptoslabs.com/)

4. **Deploy frontend**

## Security Notes

- Move resource safety prevents double-spending
- Overflow checks on all math operations
- Reentrancy protection via Move's linear types
- Rate limiting on chat messages
- Slippage protection on trades
- LP tokens locked after migration

## Gas Optimization

- Aptos parallel execution for independent transactions
- Sub-second finality
- ~$0.001 average fee per transaction
- Sponsored transactions supported

## License

MIT
