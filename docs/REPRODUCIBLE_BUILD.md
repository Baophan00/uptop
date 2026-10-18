# Reproducible build check

Proves that the bytecode running on chain is the bytecode this repository
produces, byte for byte. Run this before every mainnet publish and after every
upgrade.

## Environment

- `aptos` CLI: 7.10.2
- Package address: `0xdc2f9c69c2c5b17089471cef62c21abc8f51fcc28fe513fa6ecf18867e71376e`
- Network: testnet, `memelaunchpad` package upgrade 9
- Publish tx: `0x6656a3fcd82cde68b5e5b48b037d2ac12d19614bc2f0b1daae98f5b1039cd987`

## Build

```sh
cd contract-testnet-v3
rm -rf build
aptos move compile \
  --named-addresses memelaunchpad=0xdc2f9c69c2c5b17089471cef62c21abc8f51fcc28fe513fa6ecf18867e71376e \
  --included-artifacts none
```

`--included-artifacts none` matters: without it the compiler embeds sources and
metadata in the module and the bytes change.

## Compare

Fetch each module from the fullnode and hash it against
`build/memelaunchpad/bytecode_modules/<module>.mv`. The fullnode returns
`bytecode` as a `0x` prefixed hex string.

| Module | Bytes | SHA-256 (first 12) | Match |
| --- | --- | --- | --- |
| dex_venue | 1,103 | 6cf009ab75b3 | yes |
| launchpad | 35,515 | f5ec00cd2286 | yes |
| onchain_chat | 1,601 | d11bc6c17acf | yes |
| profile | 1,641 | 71de53c860e4 | yes |
| quote_registry | 2,464 | 968dc6a4add5 | yes |
| venue_book | 982 | fee1fe051abe | yes |

All six modules matched on 2026-10-17. Reproduce:

```sh
python3 - <<'PY'
import hashlib, json, os, urllib.request
A = "0xdc2f9c69c2c5b17089471cef62c21abc8f51fcc28fe513fa6ecf18867e71376e"
base = "contract-testnet-v3/build/memelaunchpad/bytecode_modules"
for f in sorted(os.listdir(base)):
    if not f.endswith(".mv"):
        continue
    local = open(os.path.join(base, f), "rb").read()
    name = f[:-3]
    m = json.load(urllib.request.urlopen(
        f"https://fullnode.testnet.aptoslabs.com/v1/accounts/{A}/module/{name}", timeout=40))
    bc = m["bytecode"]
    onchain = bytes.fromhex(bc[2:] if bc.startswith("0x") else bc)
    print(name, "MATCH" if local == onchain else "DIFF", len(local), len(onchain))
PY
```

## Why an earlier audit reported a size mismatch

That comparison put the local build of the new source against the on-chain
package at upgrade 8, which predates those source changes. Different code
produces different bytes. The check above compares like with like: the same
source, the same CLI version, the same build flags, against the package that was
published from it.

## Before mainnet

1. Pin the CLI version in CI or in the runbook.
2. Build with the exact command above.
3. Compare every module, not just the total size.
4. Record the CLI version, the publish tx, and the hashes in this file.
5. Do not ship a build whose module bytes differ from what was reviewed.
