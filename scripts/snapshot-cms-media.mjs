import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

const maxImageBytes = 16 * 1024 * 1024;
const maxExportBytes = 150 * 1024 * 1024;
const rasterFormats = new Set(["jpeg", "png", "webp", "heif"]);

export async function snapshotCmsMedia({
  urls,
  endpoint,
  headers,
  publicDirectory,
  fetchImage = fetch,
}) {
  const uploads = new URL("wp-content/uploads/", endpoint).pathname;
  const target = path.join(publicDirectory, "cms-media");
  const sources = [...new Set(urls.filter(Boolean))];
  if (!sources.length) return {};
  const parsed = sources.map((source) => {
    const url = new URL(source);
    if (
      url.origin !== endpoint.origin ||
      !url.pathname.startsWith(uploads) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new Error(
        "Published image is outside the configured WordPress uploads directory",
      );
    }
    return url;
  });
  await mkdir(target, { recursive: true });
  const media = {};
  let totalBytes = 0;
  let cursor = 0;

  async function copyImages() {
    while (cursor < parsed.length) {
      const index = cursor++;
      const source = parsed[index];
      const response = await fetchImage(source, {
        headers: {
          ...headers,
          Accept: "image/jpeg,image/png,image/webp,image/avif",
        },
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      const type = response.headers.get("content-type")?.split(";")[0];
      if (
        !response.ok ||
        !["image/jpeg", "image/png", "image/webp", "image/avif"].includes(
          type,
        ) ||
        !response.body ||
        Number(response.headers.get("content-length")) > maxImageBytes
      ) {
        await response.body?.cancel();
        throw new Error(
          `CMS image ${index + 1} is unavailable or not an allowed raster (HTTP ${response.status})`,
        );
      }
      const chunks = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > maxImageBytes)
          throw new Error("Published CMS image exceeds 16 MiB");
        chunks.push(chunk);
      }
      const image = sharp(Buffer.concat(chunks), {
        limitInputPixels: 40_000_000,
      });
      const metadata = await image.metadata();
      if (!rasterFormats.has(metadata.format)) {
        throw new Error(
          "Published CMS image must decode as JPEG, PNG, WebP or AVIF",
        );
      }
      const content = await image
        .autoOrient()
        .resize({
          width: 1800,
          height: 1800,
          fit: "inside",
          withoutEnlargement: true,
        })
        .webp({ quality: 85 })
        .toBuffer();
      totalBytes += content.length;
      if (totalBytes > maxExportBytes)
        throw new Error("CMS images exceed 150 MiB in the static export");
      const key = createHash("sha256").update(content).digest("hex");
      const name = `${key}.webp`;
      try {
        await writeFile(path.join(target, name), content, { flag: "wx" });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      media[sources[index]] = `/cms-media/${name}`;
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(4, sources.length) }, copyImages),
  );
  return media;
}
