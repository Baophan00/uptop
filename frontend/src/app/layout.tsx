import type { Metadata } from "next";
import WalletLate from "@/lib/wallet-late";
import DebugReadout from "@/components/DebugReadout";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import "./globals.css";

export const metadata: Metadata = {
  // The canonical origin. Without it Next falls back to localhost for every
  // absolute URL it generates, so link previews on X/Telegram pointed at
  // nothing. Keep this in step with the domain in scripts/deploy.sh.
  metadataBase: new URL("https://uptop.fun"),
  title: "Uptop, the Meme Coin Launchpad on Aptos",
  description:
    "Launch and trade meme coins on Aptos. Bonding curves, real on-chain data, creator fees.",
  openGraph: {
    type: "website",
    url: "https://uptop.fun",
    siteName: "Uptop",
    title: "Uptop, the Meme Coin Launchpad on Aptos",
    description:
      "Launch and trade meme coins on Aptos. Bonding curves, real on-chain data, creator fees.",
  },
  twitter: {
    card: "summary_large_image",
    title: "Uptop, the Meme Coin Launchpad on Aptos",
    description:
      "Launch and trade meme coins on Aptos. Bonding curves, real on-chain data, creator fees.",
  },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <head>
        {/* Fonts are linked here rather than @import-ed in globals.css:
            Tailwind v4 runs that file through Lightning CSS, which drops
            remote @import rules without warning. */}
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Archivo:wdth,wght@62..125,100..900&family=DM+Mono:wght@300;400;500&display=swap"
        />
      </head>
      <body>
        <WalletLate>
          {/* The sidebar must be a flex sibling of the content column, not a
              block above it. As a sibling it sits at full height beside the
              page; as a block it pushed every page below the fold. */}
          <div className="flex min-h-screen">
            <Header />
            <div className="app-main flex min-w-0 flex-1 flex-col">
              <div className="min-w-0 flex-1">{children}</div>
              <Footer />
            </div>
          </div>
          <DebugReadout />
        </WalletLate>
      </body>
    </html>
  );
}
