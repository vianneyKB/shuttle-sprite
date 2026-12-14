import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_SITE_URL, SITEMAP_PATHS, absoluteUrl, resolveSiteUrl, trimTrailingSlash } from "../siteUrl";

const repoFile = (relative: string) => readFileSync(resolve(__dirname, "../../..", relative), "utf8");

describe("resolveSiteUrl", () => {
  it("prefers VITE_SITE_URL and drops its trailing slash", () => {
    expect(resolveSiteUrl({ siteUrl: "https://book.example.com/", baseUrl: "/shuttle-sprite/" })).toBe(
      "https://book.example.com",
    );
  });

  it("ignores a blank VITE_SITE_URL", () => {
    expect(resolveSiteUrl({ siteUrl: "   ", origin: "https://preview.example.com", baseUrl: "/" })).toBe(
      "https://preview.example.com",
    );
  });

  it("joins the served origin to the Vite base path", () => {
    expect(resolveSiteUrl({ origin: "https://vianneykb.github.io", baseUrl: "/shuttle-sprite/" })).toBe(
      "https://vianneykb.github.io/shuttle-sprite",
    );
  });

  it("uses the bare origin in dev, where the base is /", () => {
    expect(resolveSiteUrl({ origin: "http://localhost:8080", baseUrl: "/" })).toBe("http://localhost:8080");
  });

  it("falls back to the deploy target when there is no window", () => {
    expect(resolveSiteUrl()).toBe(DEFAULT_SITE_URL);
    expect(resolveSiteUrl({ baseUrl: "/shuttle-sprite/" })).toBe(DEFAULT_SITE_URL);
  });
});

describe("absoluteUrl", () => {
  it("keeps exactly one slash between the base and the path", () => {
    expect(absoluteUrl("https://x.test/shuttle-sprite", "/auth")).toBe("https://x.test/shuttle-sprite/auth");
    expect(absoluteUrl("https://x.test/shuttle-sprite/", "auth")).toBe("https://x.test/shuttle-sprite/auth");
  });

  it("renders the home path as a single trailing slash", () => {
    expect(absoluteUrl("https://x.test/shuttle-sprite", "/")).toBe("https://x.test/shuttle-sprite/");
    expect(absoluteUrl("https://x.test/shuttle-sprite", "")).toBe("https://x.test/shuttle-sprite/");
  });

  it("never produces the // that a hard-coded base plus path used to", () => {
    for (const path of SITEMAP_PATHS) {
      expect(absoluteUrl(DEFAULT_SITE_URL, path)).not.toMatch(/[^:]\/\//);
    }
  });
});

describe("trimTrailingSlash", () => {
  it("removes any number of trailing slashes and leaves the rest alone", () => {
    expect(trimTrailingSlash("https://x.test///")).toBe("https://x.test");
    expect(trimTrailingSlash("https://x.test/a")).toBe("https://x.test/a");
  });
});

// The bundler never rewrites these three files, which is how they came to
// advertise a host the app is not deployed on (#92). Nothing but a test keeps
// them in step with DEFAULT_SITE_URL.
describe("the static files agree with DEFAULT_SITE_URL", () => {
  it("index.html canonicalises to the deploy target", () => {
    const html = repoFile("index.html");
    const canonical = /<link rel="canonical" href="([^"]+)"/.exec(html)?.[1];
    const ogUrl = /<meta property="og:url" content="([^"]+)"/.exec(html)?.[1];
    expect(canonical).toBe(`${DEFAULT_SITE_URL}/`);
    expect(ogUrl).toBe(`${DEFAULT_SITE_URL}/`);
  });

  it("every sitemap URL is on the deploy target and under its base path", () => {
    const locs = [...repoFile("public/sitemap.xml").matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    expect(locs).toEqual(SITEMAP_PATHS.map((path) => absoluteUrl(DEFAULT_SITE_URL, path)));
  });

  it("robots.txt points at the sitemap on the deploy target", () => {
    const sitemap = /^Sitemap:\s*(\S+)$/m.exec(repoFile("public/robots.txt"))?.[1];
    expect(sitemap).toBe(`${DEFAULT_SITE_URL}/sitemap.xml`);
  });

  it("no SEO tag still points at the old lovable.app host", () => {
    for (const file of ["index.html", "public/sitemap.xml", "public/robots.txt"]) {
      expect(repoFile(file)).not.toContain("shuttle-sprite.lovable.app");
    }
  });
});
