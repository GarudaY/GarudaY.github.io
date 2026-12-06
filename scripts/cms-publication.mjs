import { createHash } from "node:crypto";

export const cmsPublicationFile = "cms-publication.json";
export const publicCmsCollections = [
  "updates", "people", "courses", "events", "volunteer", "partners",
];
const maxFeedBytes = 2_000_000;

export function cmsPublicationReceipt(publicBodies, generatedAt = new Date()) {
  const collections = Object.fromEntries(publicCmsCollections.map((name) => {
    const body = publicBodies.get(name);
    if (typeof body !== "string" || !body.length) {
      throw new Error(`Missing public CMS feed for publication receipt: ${name}`);
    }
    return [name, createHash("sha256").update(body, "utf8").digest("hex")];
  }));
  return { schemaVersion: 1, generatedAt: generatedAt.toISOString(), collections };
}

export function validateCmsPublicationReceipt(receipt) {
  const collections = receipt?.collections;
  if (
    receipt?.schemaVersion !== 1 ||
    typeof receipt.generatedAt !== "string" ||
    !Number.isFinite(Date.parse(receipt.generatedAt)) ||
    !collections ||
    Object.keys(collections).length !== publicCmsCollections.length ||
    publicCmsCollections.some((name) =>
      typeof collections[name] !== "string" ||
      !/^[a-f0-9]{64}$/.test(collections[name]),
    )
  ) {
    throw new Error("Invalid production WordPress publication receipt");
  }
  return receipt;
}

export async function inspectProductionCms(receipt, siteUrl, fetchImpl = fetch) {
  if (!receipt) {
    throw new Error("Package lacks a WordPress publication receipt; rebuild from the main site's WordPress.");
  }
  const expected = validateCmsPublicationReceipt(receipt).collections;
  const checked = await Promise.all(publicCmsCollections.map(async (name) => {
    // Same path, query and Accept header as the editorial production build.
    const url = new URL("/index.php", siteUrl);
    url.searchParams.set("rest_route", "/sonnenblume/v1/" + name + "/public");
    const response = await fetchImpl(url, {
      headers: { Accept: "application/json" },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok ||
        !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
      await response.body?.cancel().catch(() => {});
      return { name, issue: "not available as JSON (HTTP " + response.status + ")", changed: false };
    }
    if (Number(response.headers.get("content-length")) > maxFeedBytes) {
      await response.body?.cancel().catch(() => {});
      return { name, issue: "feed exceeds size limit" };
    }
    const data = await response.text();
    if (Buffer.byteLength(data, "utf8") > maxFeedBytes) return { name, issue: "feed exceeds size limit" };
    let feed;
    try { feed = JSON.parse(data); } catch { return { name, issue: "invalid JSON feed" }; }
    if (feed?.schemaVersion !== 1 || !Array.isArray(feed.items)) return { name, issue: "invalid feed schema" };
    return {
      name,
      changed: createHash("sha256").update(data, "utf8").digest("hex") !== expected[name],
    };
  }));
  return checked;
}

export async function verifyProductionCms(receipt, siteUrl, fetchImpl = fetch) {
  const checked = (await inspectProductionCms(receipt, siteUrl, fetchImpl)).map((item) => item.changed
    ? { ...item, issue: "published feed differs from package" } : item);
  const failed = checked.filter(({ issue }) => issue);
  if (failed.length) {
    throw new Error("Production WordPress content does not match the package: " +
      failed.map(({ name, issue }) => name + " (" + issue + ")").join(", ") +
      ". Confirm the published records and rebuild from the main site's WordPress.");
  }
  return checked.length;
}
