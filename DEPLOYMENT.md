# Deployment Guide

## Prerequisites

- Aptos CLI v7.10.2+
- Node.js v18+
- Petra Wallet extension
- Git

## Quick Start

### 1. Clone and Setup

```bash
git clone <repo-url>
cd aptos-memelaunchpad

# Install frontend dependencies
cd frontend
npm install @aptos-labs/ts-sdk @aptos-labs/wallet-adapter-react petra-plugin-wallet-adapter
cd ..
```

### 2. Configure Aptos CLI

```bash
# Initialize Aptos CLI
aptos init --network testnet

# Fund testnet account
aptos faucet fund-account --account <your-address> --amount 100000000
```

### 3. Compile and Test

```bash
# Compile Move contracts
aptos move compile

# Run tests
aptos move test

# Run tests with coverage
aptos move test --coverage
```

### 4. Deploy Contracts

```bash
# Deploy to testnet
aptos move publish --profile testnet

# Or use the deploy script
./scripts/deploy.sh testnet
```

### 5. Update Frontend Config

Edit `frontend/src/lib/aptos.tsx`:

```typescript
const CONTRACT_ADDRESS = "0x..."; // Your published contract address
```

### 6. Run Frontend

```bash
cd frontend
npm run dev
```

Open http://localhost:3000

## Production Deployment

### 1. Security Audit

Before mainnet:
- [ ] Professional Move contract audit
- [ ] Penetration testing
- [ ] Bug bounty program
- [ ] Insurance fund setup

### 2. Mainnet Deployment

```bash
# Fund mainnet account
aptos faucet fund-account --account <your-address> --amount 1000000000 --network mainnet

# Deploy
aptos move publish --profile mainnet

# Verify on explorer
# https://explorer.aptoslabs.com/
```

### 3. Frontend Deployment

```bash
cd frontend

# Build
npm run build

# Deploy to Vercel
vercel --prod

# Or deploy to Surge
surge . --domain uptop.fun
```

## Environment Variables

Create `frontend/.env.local`:

```env
NEXT_PUBLIC_CONTRACT_ADDRESS=0x...
NEXT_PUBLIC_NETWORK=testnet
NEXT_PUBLIC_APTOS_API_URL=https://api.testnet.aptoslabs.com/v1
```

## Monitoring

- [Aptos Explorer](https://explorer.aptoslabs.com/) — Contract activity
- [Aptos CLI](https://aptos.dev/build/cli) — Query on-chain data
- Custom indexer — GraphQL for frontend data

## Troubleshooting

### Move compile errors
```bash
# Clear cache
rm -rf .move/
aptos move compile
```

### Test failures
```bash
# Run with verbose output
aptos move test --verbose
```

### Frontend wallet issues
- Clear browser cache
- Reinstall Petra extension
- Check network (testnet/mainnet)
