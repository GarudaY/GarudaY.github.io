import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyProductionCms } from "./cms-publication.mjs";
import {
  assertProductionCmsContent,
  productionSiteOrigin,
  verifyProductionRegistrations,
} from "./production-content.mjs";
import { missingWordPressOperations, verifyProductionPackage } from "./verify-production-cutover.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function verifyProductionCmsPackage(directory, { fetchImpl = fetch, expectedCommit } = {}) {
  const state = await verifyProductionPackage(directory);
  if (!state.fresh) throw new Error("This production package is too old for publication. Rebuild it.");
  if (expectedCommit && state.sourceCommit !== expectedCommit) {
    throw new Error("The production package was not built from the checked-out commit.");
  }
  assertProductionCmsContent(state.content);
  const collections = await verifyProductionCms(state.publication, productionSiteOrigin, fetchImpl);
  const index = await fetchImpl(new URL("/wp-json/", productionSiteOrigin), {
    headers: { Accept: "application/json" }, cache: "no-store", redirect: "error",
    signal: AbortSignal.timeout(12_000),
  });
  if (!index.ok || !/^application\/json(?:\s*;|$)/i.test(index.headers.get("content-type") ?? "")) {
    await index.body?.cancel().catch(() => {});
    throw new Error(`The main-site WordPress REST index is not available as JSON (HTTP ${index.status}).`);
  }
  const missing = missingWordPressOperations(await index.json());
  if (missing.length) throw new Error(`Main-site WordPress form routes are missing: ${missing.join(", ")}.`);
  const openRegistrations = await verifyProductionRegistrations(state.content, productionSiteOrigin, fetchImpl);
  return { collections, openRegistrations };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const directory = process.argv[2] ?? path.join(root, ".production-upload");
    const result = await verifyProductionCmsPackage(directory, {
      expectedCommit: process.env.SNB_PRODUCTION_SOURCE_COMMIT,
    });
    console.log(`Verified ${result.collections} main-site WordPress feeds, form routes and ${result.openRegistrations} open registrations without submitting any forms.`);
  } catch (error) {
    console.error(`Production CMS package verification failed: ${error.message}`);
    process.exitCode = 1;
  }
}
