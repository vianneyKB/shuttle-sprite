/**
 * One place that knows the site's public address.
 *
 * A canonical tag tells a search engine "the real version of this page lives
 * at this address", so a wrong host asks the deployed site to be dropped in
 * favour of one it is not on. The same host also has to appear in three static
 * files the bundler never rewrites — `index.html`, `public/sitemap.xml` and
 * `public/robots.txt` — which is how they drifted apart in the first place.
 *
 * `DEFAULT_SITE_URL` is the one value those files are checked against (see
 * `__tests__/siteUrl.test.ts`); `resolveSiteUrl` is what the running app uses,
 * so a deploy to another domain only needs `VITE_SITE_URL` set.
 */

/**
 * Where the app is published: the GitHub Pages target in
 * `.github/workflows/deploy.yml`, including the `/shuttle-sprite/` base path
 * that `vite.config.ts` builds under. No trailing slash.
 */
export const DEFAULT_SITE_URL = "https://vianneykb.github.io/shuttle-sprite";

/** Drop trailing slashes so joining a path cannot produce `//`. */
export const trimTrailingSlash = (value: string): string => value.replace(/\/+$/, "");

interface SiteUrlSources {
  /** `VITE_SITE_URL` — set this when the site moves to its own domain. */
  siteUrl?: string;
  /** Vite's `BASE_URL`: `/shuttle-sprite/` in production, `/` in dev. */
  baseUrl?: string;
  /** `window.location.origin`, or undefined where there is no window. */
  origin?: string;
}

/**
 * Resolution order: an explicit `VITE_SITE_URL`, then the origin the page is
 * actually being served from plus the Vite base path, then the deploy target.
 * The middle step is what makes a preview or custom domain self-canonicalise
 * without a rebuild.
 */
export const resolveSiteUrl = ({ siteUrl, baseUrl, origin }: SiteUrlSources = {}): string => {
  const explicit = siteUrl?.trim();
  if (explicit) return trimTrailingSlash(explicit);

  const host = origin?.trim();
  if (host) return trimTrailingSlash(`${trimTrailingSlash(host)}${baseUrl ?? "/"}`);

  return trimTrailingSlash(DEFAULT_SITE_URL);
};

/** Absolute URL for an in-app path (`/`, `/auth`, …) under `siteUrl`. */
export const absoluteUrl = (siteUrl: string, path: string): string => {
  const base = trimTrailingSlash(siteUrl);
  const rest = path.replace(/^\/+/, "");
  return rest ? `${base}/${rest}` : `${base}/`;
};

/** Public pages listed in `public/sitemap.xml`, kept here so the test can check it. */
export const SITEMAP_PATHS = ["/", "/auth", "/operator"] as const;
