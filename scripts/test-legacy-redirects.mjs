import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  renderApacheLegacyRedirects,
  renderLegacyRedirectHtml,
  validateLegacyRedirectConfiguration,
  verifyLegacyRedirectTargets,
  verifyLiveLegacySitemap,
} from "./legacy-redirects.mjs";

function targetFile(outputDirectory, target) {
  const url = new URL(target, "https://sonnenblume.invalid");
  const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "");
  return url.pathname.endsWith("/")
    ? path.join(outputDirectory, relative, "index.html")
    : path.join(outputDirectory, relative);
}

test("every indexed legacy URL has one documented redirect", async () => {
  const configuration = await validateLegacyRedirectConfiguration();
  assert.equal(configuration.sitemapPaths.length, 45);
  assert.equal(configuration.redirects.length, 45);
  assert.equal(
    new Set(configuration.redirects.map((entry) => entry.source)).size,
    45,
  );
});

test("Apache migration block uses exact rules and keeps Unicode slugs", async () => {
  const configuration = await validateLegacyRedirectConfiguration();
  const apache = renderApacheLegacyRedirects(configuration.redirects);
  assert.match(apache, /RewriteRule \^\$ \/de\/ \[R=301,L,NE\]/);
  assert.match(apache, /RewriteRule \^2025\/05\/23\/зустріч/);
  assert.match(apache, /Place this block before WordPress rules/);
  assert.equal((apache.match(/^RewriteRule /gm) ?? []).length, 45);
});

test("redirect page uses an absolute canonical and escapes attributes", () => {
  const html = renderLegacyRedirectHtml({
    target: "/de/#board",
    locale: "de",
    siteUrl: "https://sonnenblume-mg.com",
  });
  assert.match(html, /http-equiv="refresh" content="0;url=\/de\/#board"/);
  assert.match(html, /href="https:\/\/sonnenblume-mg\.com\/de\/#board"/);
});

const legacyOrigin = "https://sonnenblume-mg.com";
const sitemapIndex = "/wp-sitemap.xml";
const sitemapPages = "/wp-sitemap-posts-page-1.xml";
const sitemapFor = (locations) => `<sitemapindex>${locations.map((loc) => `<sitemap><loc>${loc}</loc></sitemap>`).join("")}</sitemapindex>`;
const pagesFor = (locations) => `<urlset>${locations.map((loc) => `<url><loc>${loc}</loc></url>`).join("")}</urlset>`;

function sitemapFixture({ index = sitemapFor([legacyOrigin + sitemapPages]), pages, status = 200 } = {}) {
  const requested = [];
  return {
    requested,
    fetchImpl: async (url, options) => {
      assert.equal(url.origin, legacyOrigin);
      assert.equal(options.redirect, "error");
      assert.ok(options.signal instanceof AbortSignal);
      requested.push(url.pathname);
      if (url.pathname === sitemapIndex) return new Response(index);
      assert.equal(url.pathname, sitemapPages);
      return new Response(pages, { status });
    },
  };
}

test("live sitemap accepts canonical encoding variants and preserves redirects to no-longer indexed URLs", async () => {
  const { sitemapPaths } = await validateLegacyRedirectConfiguration();
  const unicodePath = sitemapPaths.find((path) => path.startsWith("/2025/"));
  const { fetchImpl, requested } = sitemapFixture({
    pages: pagesFor([legacyOrigin + "/", legacyOrigin + decodeURIComponent(unicodePath), legacyOrigin + unicodePath.slice(0, -1)]),
  });
  assert.equal(await verifyLiveLegacySitemap({ fetchImpl }), 2);
  assert.deepEqual(requested, [sitemapIndex, sitemapPages]);
});

test("live sitemap blocks new WordPress addresses with no deliberate redirect", async () => {
  const { fetchImpl } = sitemapFixture({ pages: pagesFor([legacyOrigin + "/", legacyOrigin + "/neu/"]) });
  await assert.rejects(verifyLiveLegacySitemap({ fetchImpl }), /1 URL\(s\) without a redirect: \/neu\//);
});

test("live sitemap does not request off-site or unrelated child URLs", async () => {
  for (const [location, reason] of [
    ["https://elsewhere.invalid/wp-sitemap-posts-page-1.xml", /off-site URL/],
    [legacyOrigin + "/kontakt/", /unexpected child path/],
  ]) {
    const { fetchImpl, requested } = sitemapFixture({ index: sitemapFor([legacyOrigin + sitemapPages, location]) });
    await assert.rejects(verifyLiveLegacySitemap({ fetchImpl }), reason);
    assert.deepEqual(requested, [sitemapIndex]);
  }
});

test("live sitemap fails closed on missing, malformed, empty or oversized documents", async () => {
  for (const [options, reason] of [
    [{ status: 404 }, /HTTP 404/],
    [{ pages: "<urlset><url>" }, /Invalid sitemap XML/],
    [{ pages: '<!DOCTYPE urlset><urlset></urlset>' }, /Invalid sitemap XML/],
    [{ pages: "<urlset/>" }, /no usable url locations/],
    [{ pages: " ".repeat(2 * 1024 * 1024 + 1) }, /exceeds size limit/],
  ]) {
    const { fetchImpl } = sitemapFixture(options);
    await assert.rejects(verifyLiveLegacySitemap({ fetchImpl }), reason);
  }
});

test("all redirect targets and fragments must exist in the export", async () => {
  const fixture = await mkdtemp(
    path.join(os.tmpdir(), "ukr-legacy-redirects-"),
  );
  try {
    const configuration = await validateLegacyRedirectConfiguration();
    const targets = new Map();
    for (const entry of configuration.redirects) {
      const url = new URL(entry.target, "https://sonnenblume.invalid");
      const file = targetFile(fixture, entry.target);
      const state = targets.get(file) ?? {
        anchors: new Set(),
        html: file.endsWith(".html"),
      };
      if (url.hash) state.anchors.add(decodeURIComponent(url.hash.slice(1)));
      targets.set(file, state);
    }

    for (const [file, state] of targets) {
      await mkdir(path.dirname(file), { recursive: true });
      const content = state.html
        ? [...state.anchors]
            .map((id) => `<section id="${id}"></section>`)
            .join("") || "<main></main>"
        : "document";
      await writeFile(file, content);
    }

    assert.equal(await verifyLegacyRedirectTargets(fixture), 45);

    const missing = targetFile(fixture, "/de/contact/");
    await unlink(missing);
    await assert.rejects(
      verifyLegacyRedirectTargets(fixture),
      /points to missing export target \/de\/contact\//,
    );
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
