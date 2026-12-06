import { appendFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { cmsPublicationFile, inspectProductionCms, validateCmsPublicationReceipt } from "./cms-publication.mjs";
import { productionSiteOrigin } from "./production-content.mjs";

export async function detectProductionCmsUpdate(fetchImpl = fetch) {
  const url = new URL(`/${cmsPublicationFile}`, productionSiteOrigin);
  const response = await fetchImpl(url, {
    headers: { Accept: "application/json", "Cache-Control": "no-cache" },
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`The public publication receipt is not available as JSON (HTTP ${response.status}).`);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 8192) throw new Error("The public publication receipt exceeds the size limit.");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const receipt = validateCmsPublicationReceipt(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  const checked = await inspectProductionCms(receipt, productionSiteOrigin, fetchImpl);
  const broken = checked.filter(({ issue }) => issue);
  if (broken.length) {
    throw new Error(`Cannot determine whether new content is ready: ${broken.map(({ name, issue }) => `${name} (${issue})`).join(", ")}.`);
  }
  return checked.filter(({ changed }) => changed).map(({ name }) => name);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const changed = await detectProductionCmsUpdate();
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `changed=${Boolean(changed.length)}\n`);
    console.log(changed.length ? `Published WordPress changes: ${changed.join(", ")}.` : "The website already reflects all six published WordPress collections.");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
