import { createHash } from "node:crypto";

export const cmsPublicationFile = "cms-publication.json";
export const publicCmsCollections = [
  "updates", "people", "courses", "events", "volunteer", "partners",
];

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
