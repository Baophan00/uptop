"use client";

import { type CSSProperties, useEffect, useLayoutEffect, useRef } from "react";
import Link from "next/link";
import { FAUCET_URL, NETWORK, NETWORK_NAME, IS_MAINNET } from "@/lib/config";

/* CoinIcon lives in components/CoinIcon.tsx. A page must not export extra
   symbols, so it is not re-exported from here. */

/** The destinations, shown as large blocks on arrival. Home is deliberately not
    one of them: it is the page these blocks sit on, so the block led nowhere. */
const ENTRY = [
  {
    href: "/tokens",
    kicker: "Markets",
    label: "Explore",
    body: "Browse and search every coin launched here.",
  },
  {
    href: "/create",
    kicker: "Create",
    label: "Launch",
    body: "Mint a coin, pick its quote asset and the fees it charges.",
  },
  {
    href: "/stats",
    kicker: "Numbers",
    label: "Stats",
    body: "Platform totals read straight from the chain.",
  },
];

const TICKER = [
  "Live on-chain data",
  "Bonding curve launch",
  "Creator-set trade fee",
  "Creator fees held on chain",
  "Stakers earn the quote asset, streamed over an hour",
  "Quote it in APT or USDC, with more assets as they are approved",
  "Choose where it graduates",
  NETWORK_NAME,
];

/** The three steps from a name to a live market. */
const STEPS = [
  {
    step: "01",
    title: "Create",
    body: "Name your token, upload an icon, set your fee routing. One transaction deploys the bonding curve.",
  },
  {
    step: "02",
    title: "Trade",
    body: "Buyers and sellers trade directly against the bonding curve. Price moves with demand. No order books.",
  },
  {
    step: "03",
    title: "Graduate",
    body: "When the curve sells out the pool opens by itself. From there the creator's choice at launch decides what happens: the market stays on Uptop, or it moves to a DEX pool, where the LP position is locked by sending it to a dead address in the same transaction so nobody can pull that liquidity back out.",
  },
];

/**
 * Reveal on scroll.
 *
 * The section is visible by default so the page still reads with scripting
 * off; the effect arms the animation on mount and the observer releases it
 * once the section is a third of the way up the screen. One observer for the
 * whole section, and everything inside animates off the single attribute.
 */
function useReveal<T extends HTMLElement>() {
  const ref = useRef<T>(null);

  // useLayoutEffect, not useEffect: the section is visible in the server HTML,
  // and arming it after the first paint made it jump back and animate a second
  // time. Arming before paint means one visual pass, not two.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      el.dataset.state = "in";
      return;
    }

    // Anything already on screen at mount is shown as it is: a hero that fades
    // in on every visit is the jolt, not a transition.
    const box = el.getBoundingClientRect();
    if (box.top < window.innerHeight * 0.9) {
      el.dataset.state = "in";
      return;
    }

    el.dataset.state = "armed";
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          el.dataset.state = "in";
          io.disconnect();
        }
      },
      { threshold: 0.2, rootMargin: "0px 0px -12% 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  return ref;
}

export default function Home() {
  const heroRef = useRef<HTMLElement>(null);
  const howRef = useReveal<HTMLDivElement>();

  // The light behind the hero follows the pointer. One animation frame per
  // move, writing two CSS variables and one class on the section, so nothing
  // here can jank scrolling. Skipped entirely for reduced-motion visitors.
  useEffect(() => {
    const el = heroRef.current;
    if (!el) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    let raf = 0;
    let x = 0;
    let y = 0;
    const apply = () => {
      raf = 0;
      el.style.setProperty("--mx", `${x}px`);
      el.style.setProperty("--my", `${y}px`);
    };
    const onMove = (e: PointerEvent) => {
      const box = el.getBoundingClientRect();
      x = e.clientX - box.left;
      y = e.clientY - box.top;
      if (!raf) raf = requestAnimationFrame(apply);
    };
    const onEnter = () => el.classList.add("hero-lit");
    const onLeave = () => el.classList.remove("hero-lit");

    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerenter", onEnter);
    el.addEventListener("pointerleave", onLeave);
    return () => {
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerenter", onEnter);
      el.removeEventListener("pointerleave", onLeave);
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);

  return (
    <main>
      {/* ============ ENTRY ============ */}
      <section ref={heroRef} className="relative overflow-hidden">
        <div className="pointer-events-none absolute inset-0 bg-glow" />
        {/* Light and film behind the first screen. Purely decorative, and the
            only thing on the page that reacts to the pointer. */}
        <div className="atmos" aria-hidden>
          <div className="atmos-orb atmos-orb-1" />
          <div className="atmos-orb atmos-orb-2" />
          <div className="atmos-orb atmos-orb-3" />
          <div className="atmos-grid" />
          <div className="atmos-light" />
          <div className="atmos-grain" />
          <div className="atmos-scan" />
        </div>
        <div className="hero-column relative max-w-6xl mx-auto px-6 pt-20 pb-14">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <p
              className={
                NETWORK === "testnet"
                  ? "content-kicker kicker-testnet animate-rise-in"
                  : "content-kicker animate-rise-in"
              }
              style={{ "--rise-delay": "0ms" } as CSSProperties}
            >
              Aptos {NETWORK}
            </p>
            {/* The chain's next step, on the line the reader already scans. The
                pulse lives on the inner span so it does not fight the rise-in
                animation on the paragraph itself. */}
            <p
              className="content-kicker animate-rise-in"
              style={{ "--rise-delay": "80ms" } as CSSProperties}
            >
              <span className="kicker-blink">Aptos mainnet coming soon</span>
            </p>
          </div>

          {/* The test coins this build trades in have to come from somewhere, and
              on a test network a wallet starts empty. Sits right under the
              network badge, which is the line that raises the question. */}
          {NETWORK === "testnet" && (
            <p className="mt-3 text-xs text-[var(--text-dim)]">
              <a
                href={FAUCET_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-4 transition-colors hover:text-[var(--text)]"
              >
                Testnet faucet
              </a>{" "}
              for the coins to trade with.
            </p>
          )}

          {/* One line only: the mask on `.line` cuts anything that wraps, so the
              type step below is chosen against this line at its widest. */}
          <h1 className="display-hero mt-5">
            <span className="line">
              <span style={{ "--d": "0ms" } as CSSProperties}>Launching</span>{" "}
              <span style={{ "--d": "80ms" } as CSSProperties}>Culture</span>{" "}
              <span style={{ "--d": "160ms" } as CSSProperties}>on</span>{" "}
              <span style={{ "--d": "240ms" } as CSSProperties}>
                APT<span className="hero-o" role="img" aria-label="O" />S
              </span>
            </span>
          </h1>

          <div className="mt-6 flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
            <p
              className="section-subtitle animate-rise-in"
              style={{ "--rise-delay": "160ms" } as CSSProperties}
            >
              Bringing creators, traders, and internet culture together to build
              the next generation of community-driven tokens.
            </p>
            {/* Who this is for, on the line the reader already scans. Sat a step
                lower than the paragraph beside it so the two do not crowd. */}
            <p
              className="hero-built animate-rise-in shrink-0 pt-2 sm:pt-7"
              style={{ "--rise-delay": "240ms" } as CSSProperties}
            >
              Powered by the Community
            </p>
          </div>

          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4 mt-14">
            {ENTRY.map((e, i) => (
              <Link
                key={e.href}
                href={e.href}
                className="entry-tile animate-rise-in"
                style={{ "--rise-delay": `${240 + i * 90}ms` } as CSSProperties}
              >
                <span className="content-kicker">{e.kicker}</span>
                <span className="entry-tile-title">{e.label}</span>
                <span className="content-body">{e.body}</span>
              </Link>
            ))}
          </div>
        </div>
      </section>

      {/* Ticker */}
      <div className="ticker">
        <div className="marquee-track">
          {[...TICKER, ...TICKER].map((t, i) => (
            <span key={i}>{t}</span>
          ))}
        </div>
      </div>

      {/* ============ HOW IT WORKS ============ */}
      <section
        id="how-it-works"
        className="scroll-mt-4 border-t border-[var(--border)] bg-[var(--card)]"
      >
        <div ref={howRef} className="max-w-6xl mx-auto px-6 py-24">
          <div className="text-center mb-16">
            <p className="content-kicker">How it works</p>
            <h2 className="font-display text-4xl font-bold text-[var(--text)] mt-3 mb-3">
              From a name to a live market
            </h2>
            <p className="text-[var(--text-muted)] max-w-lg mx-auto">
              Three steps, all of them on chain. Nothing to seed, nobody to ask.
            </p>
          </div>

          <div className="steps">
            <span className="steps-rail" aria-hidden />
            {STEPS.map((s, i) => (
              <article
                key={s.step}
                className="step-card"
                style={{ "--i": i } as CSSProperties}
              >
                <span className="step-dot" aria-hidden />
                <StepArt index={i} />
                <div className="step-head">
                  <span className="step-num">{s.step}</span>
                  <h3 className="step-title">{s.title}</h3>
                </div>
                <p className="step-body">{s.body}</p>
              </article>
            ))}
          </div>

          {/* What a graduated coin is today, and what it becomes next. */}
          <div className="after-band">
            <div className="after-panel">
              <span className="status-pill is-live">
                <span className="status-dot" aria-hidden />
                Live now
              </span>
              <h3 className="after-title">A graduated coin keeps trading</h3>
              <p className="after-body">
                Sell the curve out and the coin keeps trading in its own Uptop pool,
                at the fee the creator set, with the same buy and sell the curve had.
                The liquidity sits on Uptop: no wallet holds a position in it,
                so nobody can pull it out.
              </p>
            </div>
            <div className="after-panel is-next">
              <span className="status-pill">{IS_MAINNET ? "Live now" : "Next up"}</span>
              <h3 className="after-title">Choose where it graduates</h3>
              <p className="after-body">
                {IS_MAINNET
                  ? "At launch the creator picks what happens at sell-out: keep the market on Uptop, or move it to a DEX pool. A DEX pool's LP position is locked by sending it to the dead address 0xdead in the same transaction, so nobody can pull it back, this site included, and that is what lets aggregators find and route the coin."
                  : "At launch the creator picks what happens at sell-out: keep the market on Uptop, or move it to a DEX pool, where the LP position is locked by sending it to a dead address in the same transaction so nobody can pull it back. The DEX move is mainnet work and is not deployed to testnet, so coins launched here keep their market on Uptop."}
              </p>
            </div>
          </div>
          {/* What this build actually is. Sits under the graduation story because
              that is where the difference between testnet and mainnet shows. */}
          <p className="after-note">
            {IS_MAINNET
              ? "Everything on this page runs on Aptos mainnet. Coins created here are live: real funds, real prices, and the code has not been audited."
              : "Everything on this page runs on Aptos testnet. Coins created here are test coins: they hold no value, and moving a market to a DEX is mainnet work that is not deployed to testnet."}
          </p>
        </div>
      </section>

      {/* ============ CREATOR FEES ============ */}
      <section className="border-t border-[var(--border)]">
        <div className="max-w-6xl mx-auto px-6 py-24">
          <div className="grid lg:grid-cols-2 gap-16 items-center">
            <div>
              <h2 className="font-display text-4xl font-bold text-[var(--text)] mb-6">
                Create the Meme.
                <br />
                Claim Your Rewards.
              </h2>
              <p className="text-[var(--text-muted)] mb-8 max-w-md leading-relaxed">
                Launch a meme on your own terms. Set the trade fee anywhere from 0% to
                2%: charge nothing and the coin still trades, or charge a fee and get
                paid on every trade. Claim whenever you like.
              </p>
              <div className="space-y-3 mb-8">
                <FeeRow label="Trade fee, set by you" value="0 to 2%" highlight />
                <FeeRow label="Set once" value="fixed at launch" />
                <FeeRow label="Charged in" value="the coin's quote asset" />
              </div>
              <div className="p-4 rounded-xl border border-[var(--border)] bg-[var(--card)]">
                <p className="text-sm text-[var(--text-muted)]">
                  <span className="text-[var(--text)] font-semibold">You pick the destination.</span>{" "}
                  Set the coin&apos;s trade fee from 0% to 2%, then choose where it goes:
                  keep it yourself, route it to everyone staking the coin, or let it buy
                  the coin back and burn it. Stakers are paid in the coin&apos;s quote
                  asset, which is APT, USDC or a staking token, and nothing is
                  airdropped to holders who do not stake. Holder fees reach stakers over
                  the hour after they are charged, so a wallet has to stay staked to
                  collect them.
                </p>
              </div>
            </div>
            <div className="panel-elevated p-8">
              <h3 className="font-display font-semibold text-lg text-[var(--text)] mb-6">
                Where the coin fee goes
              </h3>
              <div className="space-y-3">
                <FeeRow label="Keep it as the creator" value="creator" />
                <FeeRow label="Share it with stakers" value="holders" />
                <FeeRow label="Buy the coin back and burn it" value="buyback" />
              </div>
              <div className="mt-6 pt-6 border-t border-[var(--border)]">
                <div className="flex justify-between text-sm mb-2">
                  <span className="text-[var(--text-muted)]">Trade fee</span>
                  <span className="font-mono font-semibold text-[var(--text)]">0 to 2%, you set it</span>
                </div>
                <div className="flex justify-between text-sm mb-2">
                  <span className="text-[var(--text-muted)]">Claim</span>
                  <span className="font-mono font-semibold text-[var(--text)]">any time</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span className="text-[var(--text-muted)]">Charged in</span>
                  <span className="font-mono font-semibold text-[var(--text)]">
                    the coin&apos;s quote asset
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ============ CTA ============ */}
      <section className="border-t border-[var(--border)] bg-[var(--card)]">
        <div className="max-w-6xl mx-auto px-6 py-32 text-center">
          <h2 className="font-display text-5xl font-bold text-[var(--text)] mb-6">
            Ready to Launch?
          </h2>
          <p className="text-lg text-[var(--text-muted)] mb-10 max-w-lg mx-auto">
            One transaction. No liquidity needed. Your coin is trading in seconds.
          </p>
          <div className="flex flex-wrap justify-center gap-4">
            <Link
              href="/create"
              className="btn btn-primary btn-lg btn-arrow"
            >
              Launch a meme
              <svg
                className="arrow w-5 h-5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M17 8l4 4m0 0l-4 4m4-4H3"
                />
              </svg>
            </Link>
            <Link href="/tokens" className="btn btn-secondary btn-lg">
              Explore coins
            </Link>
          </div>
        </div>
      </section>
    </main>
  );
}

/**
 * A small sketch per step, drawn with the reveal rather than shown flat: the
 * line draws itself, the bar fills, the ring pulses out. Stroke lengths are
 * fixed because the paths are, so the dash values are exact, not estimated.
 */
function StepArt({ index }: { index: number }) {
  if (index === 0) {
    // A coin appearing: a core with a ring that keeps pushing outward.
    return (
      <span className="step-art" aria-hidden>
        <svg viewBox="0 0 132 64">
          <circle className="art-ring" cx="30" cy="32" r="8" />
          <circle className="art-core" cx="30" cy="32" r="5" />
          <path className="art-line" d="M52 32h64" />
          <circle className="art-dot" cx="52" cy="32" r="2.5" />
          <circle className="art-dot" cx="86" cy="32" r="2.5" />
          <circle className="art-dot" cx="116" cy="32" r="2.5" />
        </svg>
      </span>
    );
  }

  if (index === 1) {
    // A curve being traded: the price path draws in and the last print lands.
    return (
      <span className="step-art" aria-hidden>
        <svg viewBox="0 0 132 64">
          <path
            className="art-line"
            d="M6 54c12 0 18-2 26-8s12-14 20-18 14-4 22-2 14 6 20 4 14-4 22-6"
          />
          <circle className="art-dot" cx="116" cy="24" r="3.5" />
          <path className="art-base" d="M6 56h114" />
        </svg>
      </span>
    );
  }

  // Sold out: the curve hands over to a pool, whose depth fills in.
  return (
    <span className="step-art" aria-hidden>
      <svg viewBox="0 0 132 64">
        <path className="art-line" d="M6 52c26 0 46-6 56-14s18-14 30-14h34" />
        <rect className="art-bar" x="6" y="44" width="120" height="10" rx="3" />
        <circle className="art-dot" cx="92" cy="26" r="3" />
        <circle className="art-dot" cx="126" cy="24" r="3" />
      </svg>
    </span>
  );
}

function FeeRow({
  label,
  value,
  highlight,
}: {
  label: string;
  value: string;
  highlight?: boolean;
}) {
  return (
    <div className="flex items-center justify-between p-3 rounded-lg bg-[var(--card)] border border-[var(--border)]">
      <span className="text-sm text-[var(--text-muted)]">{label}</span>
      <span
        className={`font-mono font-semibold ${
          highlight ? "text-[var(--buy)]" : "text-[var(--text)]"
        }`}
      >
        {value}
      </span>
    </div>
  );
}
