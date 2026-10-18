import Link from "next/link";

/**
 * An honest placeholder for a route that was never built.
 *
 * These routes used to `redirect("/")`, which silently moved a visitor (or an
 * old bookmark) to the home page with no explanation. Saying the section does
 * not exist yet is better than pretending the address was wrong.
 */
export default function NotBuilt({ title }: { title: string }) {
  return (
    <main className="max-w-2xl mx-auto px-6 py-24 text-center">
      <h1 className="font-serif text-3xl font-bold text-[var(--text)] mb-3">{title}</h1>
      <p className="text-sm text-[var(--text-muted)] mb-6">
        This section is not built yet. Nothing on your side is broken.
      </p>
      <Link href="/" className="btn btn-primary px-5 py-2.5">
        Back to the board
      </Link>
    </main>
  );
}
