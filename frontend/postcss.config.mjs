/** Tailwind 4 has to be wired for the bundler actually used.
 *
 * The webpack build reads PostCSS config, so utilities live here. The
 * Turbopack-only loader in next.config.ts stays for `next dev`.
 *
 * Without this file the production build emitted Tailwind's base layer and no
 * utilities at all: every class in the app resolved to nothing and the site
 * rendered as unstyled HTML.
 */
const config = {
  plugins: {
    "@tailwindcss/postcss": {},
  },
};

export default config;
