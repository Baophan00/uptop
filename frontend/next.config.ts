import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "export",
  /* The wallet packages ship prebuilt with syntax newer than some of the
     browsers that visit this site (nullish assignment, class static blocks).
     An older engine cannot parse those files at all: the chunk dies with
     "Invalid or unexpected token", the wallet never appears and every page that
     needs it looks broken. Transpiling them down to the browser list in
     package.json is what makes the same code run there. */
  transpilePackages: [
    "@aptos-labs/wallet-adapter-react",
    "@aptos-labs/wallet-adapter-core",
    "@aptos-labs/wallet-standard",
    "@aptos-labs/script-composer-pack",
    "@aptos-labs/aptos-dynamic-transaction-composer",
    "@aptos-labs/ts-sdk",
    "@wallet-standard/app",
    "@wallet-standard/base",
    "@wallet-standard/core",
    "@wallet-standard/features",
    "@wallet-standard/wallet",
    "petra-plugin-wallet-adapter",
  ],
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
