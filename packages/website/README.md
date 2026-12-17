# butin-website — butin.app

The Butin marketing site + docs. **Next 16 (App Router) · React 19 · Tailwind v4 · Fumadocs · pnpm.**
Built for **static export** (static host decided at deploy on price).

Part of the Butin monorepo (Apache-2.0, with MIT author SDK & plugins; see LICENSING.md).

## Run

```bash
pnpm install
pnpm -C packages/website dev     # http://localhost:3000
```

The docs collections are defined in `lib/source.ts` (`defineDocs` from `fumadocs-mdx/macro`) and compiled by
`createMDX` in `next.config.mjs` on dev/build; nothing is generated ahead of time.

## Routes

| Route       | File                                               | What                                                                                                                                                  |
| ----------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/`         | `app/(home)/page.tsx`                              | Landing (hero w/ product shot · gap · mechanism · showcase · carnet proof · local-first · dev snippet · CTA); real app screenshots in `public/shots/` |
| `/docs/*`   | `content/docs/*.mdx` + `app/docs/`                 | 10 MDX pages, sidebar via `content/docs/meta.json`                                                                                                    |
| `/services` | `app/(home)/services/page.tsx` + `lib/services.ts` | Catalog; brand-color letter monograms (no shipped logos)                                                                                              |
| `/tour`     | `app/tour/page.tsx`                                | Full-bleed iframe of `public/onboarding.html` (the deck)                                                                                              |

Chrome: `components/site-header.tsx` · `site-footer.tsx` · `brand.tsx` (mark + wordmark).
Brand tokens + fonts in `app/global.css` and `app/layout.tsx`.

## Key decisions

- **Canonical domain = butin.app**; `.io` → 301 to it; `.dev` reserved as future docs home.
- **Docs single source of truth = the MDX here.** Edit the MDX under `content/docs/`.
- **Catalog curation:** the catalog in `lib/services.ts` mirrors the real `../../plugins/*` plugin meta
  (id, name, vendor, color, capability tabs), grouped `ai` / `dev` / `beyond`. Entries flagged `held: true`
  are not rendered (flip deliberately). Re-sync when plugins change.
- **Product screenshots:** `public/shots/*.png` are captured from the seeded demo (`pnpm seed-demo --home
  ./.demo-home` → `pnpm build` → `node scripts/shots.mjs`), so they carry only synthetic data. Re-run
  `scripts/shots.mjs` to refresh them after a UI change.

## Status — live on butin.app (2026-09-09)

Scaffold · landing · docs · services catalog · tour, then the polish pass and the deploy. Dark-first, no
console errors, verified in-browser and against the built export at phone width.

## Deploy

**butin.app**, as a Cloudflare Worker (`butin-website`) serving the static export. Pushing to `master` with
changes under `packages/website/**` builds and deploys it; a PR uploads a preview version and comments the
URL. Both jobs are in [`.github/workflows/website.yml`](../../.github/workflows/website.yml).

- **Static export.** `output: 'export'` in `next.config.mjs`. Nothing renders on demand, so docs search is an
  index exported at build time (`app/static.json`) that the browser downloads and queries — see
  `components/search-dialog.tsx`, which is fumadocs' own `DefaultSearchDialog` driven by `useStaticSearch`
  pointed at that index. **Re-diff it against the shipped component on a fumadocs bump.**
- **Every metadata route needs `export const dynamic = 'force-static'`.** `output: 'export'` refuses to guess
  whether a route is static, and fails the build rather than assume. `robots.ts` and `sitemap.ts` both carry
  it. Any new one will need it too.
- **The social card is a committed PNG**, not an `opengraph-image.tsx` route. The route works, but an exported
  route emits a file at its own path — `out/opengraph-image`, with no extension — and an asset server derives
  content-type from the extension, so the card would ship as `application/octet-stream` and unfurls would
  quietly render nothing. `pnpm og` regenerates `app/opengraph-image.png`. The same reasoning is why the
  search index is `/static.json` and not `/api/search`.
- **Prefetching is off, deliberately** — `components/site-link.tsx`, which the whole site imports instead of
  `next/link`. Next 16 prefetches a per-_segment_ payload (`/__next.<segment>/…`), and the export only writes
  that tree under each already-resolved page, so hovering any nav link from `/` fetched
  `/__next.docs/$oc$slug.txt`, took a 307 to the percent-encoded form, and 404'd — every hover, on every page.
  `experimental.clientSegmentCache: false` would target it but was removed in 16.2.9. Clicking still fetches
  the per-route payload (`docs.txt`) that the export _does_ write, so navigation is unaffected. Revisit on a
  Next bump.
- **Hostnames.** `butin.app` + `www.butin.app` are declared in `wrangler.jsonc` as Worker **custom domains**,
  so Cloudflare owns those DNS records. **Never add an A/AAAA record for either** — an existing record makes
  the attachment fail with `100117`. `www` and `butin.io` both 301 to the apex via zone rulesets declared in
  the icitte repo (`packages/infra/src/projects/butin.ts`), and a dynamic redirect runs before Workers, so
  `www` never actually reaches this site.
- **Analytics.** Cloudflare Web Analytics — cookieless, sets nothing on the visitor's machine, so no consent
  banner. **This package ships no analytics code and must not.** Cloudflare injects the beacon at the edge, on
  Worker-served responses included; it is enabled once in the dashboard per zone and there is nothing to wire.
  **Do not hand-add the snippet** — a hand-written tag carries only a token, and the beacon posts to the central
  `cloudflareinsights.com/cdn-cgi/rum` unless its config also carries `version`, which only the edge-injected
  tag has. That endpoint refuses it, so the page ends up with two beacons, a CORS error and a 503 on every load,
  while the injected one was already reporting fine. (Done, undone, 2026-09-09.) **Do not add GA4 or any
  third-party tracker here either:** the product's claim is that your data stays on your machine, and Law 25
  would require a consent banner on the privacy product's own homepage.
