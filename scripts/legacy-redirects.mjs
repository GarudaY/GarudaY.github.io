import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { XMLParser, XMLValidator } from "fast-xml-parser";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const configurationPath = path.join(root, "scripts", "legacy-redirects.json");

function normalizePathname(value) {
  if (typeof value !== "string" || !value.startsWith("/")) {
    throw new Error(`Legacy path must start with /: ${String(value)}`);
  }
  const url = new URL(value, "https://sonnenblume.invalid");
  if (url.origin !== "https://sonnenblume.invalid" || url.search) {
    throw new Error(
      `Legacy path must be same-origin and have no query: ${value}`,
    );
  }
  if (decodeURIComponent(url.pathname).split("/").includes("..")) {
    throw new Error(`Legacy path may not traverse directories: ${value}`);
  }
  return `${url.pathname}${url.hash}`;
}

export async function readLegacyRedirectConfiguration() {
  const parsed = JSON.parse(await readFile(configurationPath, "utf8"));
  if (!Array.isArray(parsed.sitemapPaths) || !Array.isArray(parsed.redirects)) {
    throw new Error(
      "Legacy redirect configuration is missing its path arrays.",
    );
  }
  return parsed;
}

export async function validateLegacyRedirectConfiguration() {
  const configuration = await readLegacyRedirectConfiguration();
  const inventory = configuration.sitemapPaths.map(normalizePathname);
  const redirects = configuration.redirects.map((entry) => ({
    ...entry,
    source: normalizePathname(entry.source),
    target: normalizePathname(entry.target),
  }));
  const inventorySet = new Set(inventory);
  const redirectSources = redirects.map((entry) => entry.source);
  const redirectSet = new Set(redirectSources);

  if (inventorySet.size !== inventory.length) {
    throw new Error("Legacy sitemap inventory contains duplicate paths.");
  }
  if (redirectSet.size !== redirects.length) {
    throw new Error("Legacy redirect map contains duplicate source paths.");
  }

  const missing = inventory.filter((source) => !redirectSet.has(source));
  const unknown = redirectSources.filter((source) => !inventorySet.has(source));
  if (missing.length || unknown.length) {
    throw new Error(
      `Legacy redirect coverage mismatch. Missing: ${missing.join(", ") || "none"}; ` +
        `unknown: ${unknown.join(", ") || "none"}.`,
    );
  }

  for (const entry of redirects) {
    if (!entry.reason?.trim()) {
      throw new Error(`Legacy redirect lacks a reason: ${entry.source}`);
    }
    if (entry.source === entry.target) {
      throw new Error(`Legacy redirect loops to itself: ${entry.source}`);
    }
  }

  return { ...configuration, sitemapPaths: inventory, redirects };
}

function exportPathForTarget(outputDirectory, target) {
  const { pathname } = new URL(target, "https://sonnenblume.invalid");
  const relative = decodeURIComponent(pathname).replace(/^\/+/, "");
  return pathname.endsWith("/")
    ? path.join(outputDirectory, relative, "index.html")
    : path.join(outputDirectory, relative);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function escapeHtml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function getLegacyRedirectDirectory(outputDirectory, source) {
  const decoded = decodeURIComponent(
    new URL(source, "https://sonnenblume.invalid").pathname,
  );
  return path.join(outputDirectory, decoded.replace(/^\/+|\/+$/g, ""));
}

export function renderLegacyRedirectHtml({ target, locale = "de", siteUrl }) {
  const label = locale === "uk" ? "Перейти на сайт" : "Zur Website";
  const safeTarget = escapeHtml(target);
  const canonical = escapeHtml(
    new URL(target, `${siteUrl.replace(/\/$/, "")}/`).toString(),
  );
  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,follow">
<meta http-equiv="refresh" content="0;url=${safeTarget}">
<link rel="canonical" href="${canonical}">
<title>SONNENBLUME</title>
</head>
<body><a href="${safeTarget}">${label}</a></body>
</html>
`;
}

export function renderApacheLegacyRedirects(redirects) {
  const rules = redirects.map(({ source, target }) => {
    const decoded = decodeURIComponent(
      new URL(source, "https://sonnenblume.invalid").pathname,
    );
    const trimmed = decoded.replace(/^\/+|\/+$/g, "");
    const pattern = trimmed ? `^${escapeRegExp(trimmed)}/?$` : "^$";
    return `RewriteRule ${pattern} ${target} [R=301,L,NE]`;
  });
  return `# BEGIN SONNENBLUME legacy redirects
# Generated from scripts/legacy-redirects.json. Place this block before WordPress rules.
<IfModule mod_rewrite.c>
RewriteEngine On
${rules.join("\n")}
</IfModule>
# END SONNENBLUME legacy redirects
`;
}

export async function verifyLegacyRedirectTargets(outputDirectory) {
  const configuration = await validateLegacyRedirectConfiguration();
  for (const entry of configuration.redirects) {
    const targetFile = exportPathForTarget(outputDirectory, entry.target);
    try {
      await access(targetFile);
    } catch {
      throw new Error(
        `${entry.source} points to missing export target ${entry.target}`,
      );
    }

    const targetUrl = new URL(entry.target, "https://sonnenblume.invalid");
    if (targetUrl.hash && targetFile.endsWith(".html")) {
      const id = decodeURIComponent(targetUrl.hash.slice(1));
      const html = await readFile(targetFile, "utf8");
      const anchorPattern = new RegExp(`\\bid=["']${escapeRegExp(id)}["']`);
      if (!anchorPattern.test(html)) {
        throw new Error(
          `${entry.source} points to missing anchor ${entry.target}`,
        );
      }
    }
  }
  return configuration.redirects.length;
}

const sitemapParser = new XMLParser({ parseTagValue: false, processEntities: false, maxNestedTags: 12 });
const maxSitemapBytes = 2 * 1024 * 1024;

function parseSitemapUrl(value, origin) {
  const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : null;
  if (!url || url.origin !== origin || url.username || url.password || url.search || url.hash) {
    throw new Error("Legacy sitemap contains an invalid or off-site URL.");
  }
  return url;
}

async function readSitemapLocations(url, rootTag, entryTag, fetchImpl) {
  const response = await fetchImpl(url, {
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(8_000),
  });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error(`Sitemap request failed: ${url.pathname} (HTTP ${response.status}).`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let xml = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxSitemapBytes) throw new Error(`Sitemap exceeds size limit: ${url.pathname}.`);
      xml += decoder.decode(value, { stream: true });
    }
    xml += decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(xml) || XMLValidator.validate(xml) !== true) {
    throw new Error(`Invalid sitemap XML: ${url.pathname}.`);
  }
  const entries = sitemapParser.parse(xml)?.[rootTag]?.[entryTag];
  const locations = (Array.isArray(entries) ? entries : [entries]).map((entry) => entry?.loc);
  if (locations.some((location) => typeof location !== "string" || !location)) {
    throw new Error(`Sitemap has no usable ${entryTag} locations: ${url.pathname}.`);
  }
  return locations;
}

function legacyPathKey(pathname) {
  return pathname.replace(/%[\da-f]{2}/gi, (escape) => escape.toUpperCase()).replace(/\/$/, "") || "/";
}

export async function verifyLiveLegacySitemap({ fetchImpl = fetch, siteUrl } = {}) {
  const configuration = await validateLegacyRedirectConfiguration();
  const origin = new URL(siteUrl ?? configuration.source).origin;
  const source = parseSitemapUrl(configuration.source, origin);
  const childLocations = await readSitemapLocations(source, "sitemapindex", "sitemap", fetchImpl);
  const children = [...new Set(childLocations)].map((location) => {
    const url = parseSitemapUrl(location, origin);
    if (!/^\/wp-sitemap-[\w-]+\.xml$/.test(url.pathname)) {
      throw new Error("Legacy sitemap index contains an unexpected child path.");
    }
    return url;
  });
  if (children.length > 32) throw new Error("Legacy sitemap index exceeds the child document limit.");

  const live = new Map();
  for (let offset = 0; offset < children.length; offset += 4) {
    const pageGroups = await Promise.all(children.slice(offset, offset + 4).map((child) =>
      readSitemapLocations(child, "urlset", "url", fetchImpl),
    ));
    for (const page of pageGroups.flat()) {
      const { pathname } = parseSitemapUrl(page, origin);
      live.set(legacyPathKey(pathname), pathname);
    }
  }
  const captured = new Set(configuration.sitemapPaths.map(legacyPathKey));
  const added = [...live].filter(([key]) => !captured.has(key)).map(([, pathname]) => pathname);
  if (added.length) {
    throw new Error(`Legacy sitemap has ${added.length} URL(s) without a redirect: ${added.slice(0, 8).join(", ")}.`);
  }
  return live.size;
}

async function main() {
  const args = process.argv.slice(2);
  const outputFlag = args.indexOf("--output");
  const apacheFlag = args.indexOf("--apache");
  const configuration = await validateLegacyRedirectConfiguration();
  let message = `Verified ${configuration.redirects.length} legacy redirects`;

  if (outputFlag >= 0) {
    const outputDirectory = path.resolve(args[outputFlag + 1]);
    const count = await verifyLegacyRedirectTargets(outputDirectory);
    message += ` and ${count} export targets`;
  }
  if (args.includes("--fetch-live")) {
    const count = await verifyLiveLegacySitemap();
    message += `; all ${count} live sitemap paths are covered`;
  }
  if (apacheFlag >= 0) {
    const destination = path.resolve(args[apacheFlag + 1]);
    await writeFile(
      destination,
      renderApacheLegacyRedirects(configuration.redirects),
      "utf8",
    );
    message += `; wrote ${destination}`;
  }
  console.log(`${message}.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
