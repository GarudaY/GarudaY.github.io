import { renderApacheLegacyRedirects, validateLegacyRedirectConfiguration } from "./legacy-redirects.mjs";

export const cutoverRootFiles = ["robots.txt", "sitemap.xml", "favicon.ico"];
export const cutoverRootDirectory = "snb-cutover-root";
export const cutoverRootPath = (name) => `${cutoverRootDirectory}/${name}`;

export function renderProductionApacheRules(redirects) {
  const internalRules = cutoverRootFiles.map((name) =>
    `RewriteRule ^${name.replaceAll(".", "\\.")}$ /${cutoverRootPath(name)} [END]`,
  );
  return renderApacheLegacyRedirects(redirects).replace(
    "\n</IfModule>", `\n# Keep the old public metadata in place until this block is enabled.\n${internalRules.join("\n")}\n</IfModule>`,
  );
}

export async function productionLegacyPaths() {
  const { redirects } = await validateLegacyRedirectConfiguration();
  const directories = redirects.map(({ source }) =>
    decodeURIComponent(new URL(source, "https://sonnenblume.invalid").pathname)
      .replace(/^\/+|\/+$/g, "").toLowerCase(),
  );
  const fallbacks = new Set(directories.map((name) => name ? name + "/index.html" : "index.html"));
  const legacyDirectories = directories.filter(Boolean);
  return {
    fallbacks,
    redirects,
    assertSafe(relative) {
      const name = relative.toLowerCase();
      if (name === "index.html" || cutoverRootFiles.includes(name) ||
          legacyDirectories.some((legacy) => name === legacy || name.startsWith(legacy + "/"))) {
        throw new Error("Production upload could shadow an active WordPress address: " + relative);
      }
    },
  };
}

export async function verifyLegacyHttpRedirects(siteUrl, fetchImpl = fetch) {
  const { redirects } = await validateLegacyRedirectConfiguration();
  for (let offset = 0; offset < redirects.length; offset += 6) {
    await Promise.all(redirects.slice(offset, offset + 6).map(async ({ source, target }) => {
      const request = new URL(source, siteUrl);
      const expected = new URL(target, siteUrl);
      const response = await fetchImpl(request, {
        redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(10_000),
      });
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (response.status !== 301 || !location || new URL(location, request).href !== expected.href) {
        throw new Error("Old address did not return its exact HTTP 301: " + source);
      }
    }));
  }
  return redirects.length;
}
