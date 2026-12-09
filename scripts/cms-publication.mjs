import { createHash } from "node:crypto";

export const cmsPublicationFile = "cms-publication.json";
export const publicCmsCollections = [
  "updates", "people", "courses", "events", "volunteer", "partners",
];
const maxFeedBytes = 2_000_000;
const tryTimeoutMs = 12_000;

export class CmsReadError extends Error {
  constructor(message, retryable = false, retryAfter = null) {
    super(message);
    this.retryable = retryable;
    this.retryAfter = retryAfter;
  }
}

export async function readCmsJsonText(url, limit, fetchImpl, {
  wait = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
  onRetry = () => {},
} = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetchImpl(url, {
        headers: { Accept: "application/json", "Cache-Control": "no-cache" },
        redirect: "error", cache: "no-store", signal: AbortSignal.timeout(tryTimeoutMs),
      });
      if (!response.ok || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
        await response.body?.cancel().catch(() => {});
        const status = response.status;
        const retryHeader = response.headers.get("retry-after");
        const retryAfter = retryHeader === null ? null : /^\d+$/.test(retryHeader)
          ? Number(retryHeader) * 1000 : Date.parse(retryHeader) - Date.now();
        throw new CmsReadError(`not available as JSON (HTTP ${status})`,
          status === 408 || status === 429 || (status >= 500 && status <= 599), retryAfter);
      }
      if (!response.body) throw new CmsReadError("empty JSON response");
      if (Number(response.headers.get("content-length")) > limit) {
        await response.body.cancel().catch(() => {});
        throw new CmsReadError("response exceeds size limit");
      }
      const reader = response.body.getReader();
      const chunks = [];
      let bytes = 0;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > limit) throw new CmsReadError("response exceeds size limit");
          chunks.push(value);
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      // Match the UTF-8 decoding used by Response.text() in the snapshot build.
      return new TextDecoder().decode(Buffer.concat(chunks));
    } catch (error) {
      const failure = error instanceof CmsReadError ? error
        : error?.name === "TimeoutError" || error?.name === "AbortError" ? new CmsReadError("request timed out", true)
        : error instanceof TypeError ? new CmsReadError("network read failed", true) : null;
      if (!failure) throw error;
      const pause = Math.max([750, 2000][attempt] ?? 0, Number.isNaN(failure.retryAfter) ? 0 : (failure.retryAfter ?? 0));
      if (!failure.retryable || attempt >= 2 || pause > 5000) throw failure;
      onRetry(failure.message, attempt + 1);
      await wait(pause);
    }
  }
}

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

export async function inspectProductionCms(receipt, siteUrl, fetchImpl = fetch, { wait, onRetry } = {}) {
  if (!receipt) {
    throw new Error("Package lacks a WordPress publication receipt; rebuild from the main site's WordPress.");
  }
  const expected = validateCmsPublicationReceipt(receipt).collections;
  async function check(name) {
    // Same path, query and Accept header as the editorial production build.
    const url = new URL("/index.php", siteUrl);
    url.searchParams.set("rest_route", "/sonnenblume/v1/" + name + "/public");
    let data;
    try {
      data = await readCmsJsonText(url, maxFeedBytes, fetchImpl, {
        wait, onRetry: (reason, count) => onRetry?.(name, reason, count),
      });
    } catch (error) {
      if (!(error instanceof CmsReadError)) throw error;
      return { name, issue: error.message, changed: false };
    }
    let feed;
    try { feed = JSON.parse(data); } catch { return { name, issue: "invalid JSON feed" }; }
    if (feed?.schemaVersion !== 1 || !Array.isArray(feed.items)) return { name, issue: "invalid feed schema" };
    return {
      name,
      changed: createHash("sha256").update(data, "utf8").digest("hex") !== expected[name],
    };
  }
  const checked = [];
  for (let offset = 0; offset < publicCmsCollections.length; offset += 3) {
    checked.push(...await Promise.all(publicCmsCollections.slice(offset, offset + 3).map(check)));
  }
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
