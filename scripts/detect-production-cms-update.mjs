import { appendFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { cmsPublicationFile, inspectProductionCms, readCmsJsonText, validateCmsPublicationReceipt } from "./cms-publication.mjs";
import { productionSiteOrigin } from "./production-content.mjs";

export async function detectProductionCmsUpdate(fetchImpl = fetch, { wait, onRetry } = {}) {
  const url = new URL(`/${cmsPublicationFile}`, productionSiteOrigin);
  let published;
  try {
    published = await readCmsJsonText(url, 8192, fetchImpl, {
      wait, onRetry: (reason, count) => onRetry?.("website receipt", reason, count),
    });
  } catch (error) {
    throw new Error(`Cannot read the public website receipt: ${error.message}`, { cause: error });
  }
  const receipt = validateCmsPublicationReceipt(JSON.parse(published));
  const checked = await inspectProductionCms(receipt, productionSiteOrigin, fetchImpl, { wait, onRetry });
  const broken = checked.filter(({ issue }) => issue);
  if (broken.length) {
    throw new Error(`Cannot determine whether new content is ready: ${broken.map(({ name, issue }) => `${name} (${issue})`).join(", ")}.`);
  }
  return checked.filter(({ changed }) => changed).map(({ name }) => name);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const changed = await detectProductionCmsUpdate(fetch, {
      onRetry: (source, reason, count) => console.warn(`Retry ${count} for ${source}: ${reason}.`),
    });
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `changed=${Boolean(changed.length)}\n`);
    console.log(changed.length ? `Published WordPress changes: ${changed.join(", ")}.` : "The website already reflects all six published WordPress collections.");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
