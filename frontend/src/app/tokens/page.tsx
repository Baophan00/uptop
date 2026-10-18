import CoinBoard from "@/components/CoinBoard";
import { NETWORK_NAME } from "@/lib/config";

export const metadata = {
  title: "Explore coins | Uptop",
};

export default function Page() {
  return (
    <main>
      <div className="max-w-6xl mx-auto px-6 pt-12">
        <h1 className="font-display text-4xl font-bold text-[var(--text)] mb-2">
          Explore coins
        </h1>
        <p className="text-[var(--text-muted)]">
          Live on-chain data from {NETWORK_NAME}. Aggregate totals sum coins across
          quote assets (APT and USDC) and so mix denominations. Open a coin for
          its own numbers.
        </p>
        {/* A coin called UPTOP sits on this board because a user made it, so
            the platform says once that it has no token of its own. */}
        <p className="mt-3 inline-flex items-center gap-2 rounded-md bg-[#E5B567] px-3 py-1.5 text-xs font-semibold text-[#121212] whitespace-nowrap">
          <span aria-hidden>!</span>
          Uptop does not have an official platform token
        </p>
      </div>
      <CoinBoard showHeading={false} />
    </main>
  );
}
