import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const courses = [
  ["maliuvannia-daniil-babych", "course-drawing-workshop.webp"],
  ["khoreohrafiia-studiia-mriya", "course-mriya-costume-class.webp"],
];
const locales = ["de", "uk"];
const imageTags = (html) => [...html.matchAll(/<img\b[^>]*>/g)].map(([tag]) => tag);

async function thumbnail(input) {
  return sharp(input, { limitInputPixels: 40_000_000 })
    .autoOrient()
    .resize(32, 32, { fit: "fill" })
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer();
}

export async function verifyNovemberEditorialRelease({ directory, snapshot }) {
  if (!snapshot?.origin || !Array.isArray(snapshot.courses?.items) || !Array.isArray(snapshot.people?.items)) {
    throw new Error("This review requires a CMS-backed release build.");
  }
  const expectedPhotos = [];
  for (const [slug, filename] of courses) {
    const image = snapshot.courses.items.find((item) => item.slug === slug)?.image;
    const bundled = snapshot.media?.[image?.url];
    const key = bundled?.match(/^\/cms-media\/([a-f0-9]{64})\.webp$/)?.[1];
    if (!key) throw new Error(`No bundled CMS cover for ${slug}.`);
    const bytes = await readFile(path.join(directory, "cms-media", `${key}.webp`));
    if (createHash("sha256").update(bytes).digest("hex") !== key) {
      throw new Error(`Bundled CMS cover failed its checksum for ${slug}.`);
    }
    const [actual, approved] = await Promise.all([
      thumbnail(bytes), thumbnail(path.join(root, "public", "images", "community", filename)),
    ]);
    const difference = actual.reduce((sum, value, index) => sum + Math.abs(value - approved[index]), 0) / actual.length;
    if (actual.length !== approved.length || !Number.isFinite(difference) || difference > 8) {
      throw new Error(`The CMS export still has a different cover for ${slug}; apply the approved November photograph in WordPress.`);
    }
    expectedPhotos.push({ slug, bundled, alt: image.alt });
  }

  const chair = snapshot.people.items.find((item) => item.slug === "natalia-petrova")?.image;
  const portrait = snapshot.media?.[chair?.url];
  if (chair?.focus !== 26 || !/^\/cms-media\/[a-f0-9]{64}\.webp$/.test(portrait ?? "")) {
    throw new Error("The CMS portrait of Natalia Petrova must use vertical focus 26.");
  }

  for (const locale of locales) {
    for (const relative of ["courses", ...courses.map(([slug]) => `courses/${slug}`)]) {
      const html = await readFile(path.join(directory, locale, relative, "index.html"), "utf8");
      const tags = imageTags(html);
      for (const { bundled, alt } of expectedPhotos.filter(({ slug }) =>
        relative === "courses" || relative === `courses/${slug}`,
      )) {
        if (!alt?.[locale] || !tags.some((tag) => tag.includes(`src="${bundled}"`) && tag.includes(`alt="${alt[locale]}"`))) {
          throw new Error(`Approved course cover is missing in rendered ${locale}/${relative}.`);
        }
      }
    }
    const home = await readFile(path.join(directory, locale, "index.html"), "utf8");
    const boardChair = home.match(/<article\b[^>]*\bboard-chair-card\b[^>]*>[\s\S]*?<\/article>/)?.[0] ?? "";
    if (!imageTags(boardChair).some((tag) => tag.includes(`src="${portrait}"`) && tag.includes("object-position:50% 26%"))) {
      throw new Error(`The approved portrait framing is not rendered in ${locale}.`);
    }
  }
  return { photos: expectedPhotos.length, locales: locales.length };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const directory = path.join(root, ".pages-out");
  const snapshot = JSON.parse(await readFile(path.join(root, ".pages-work", "src", "content", "cms-static-snapshot.json"), "utf8"));
  const verified = await verifyNovemberEditorialRelease({ directory, snapshot });
  console.log(`November changes verified: ${verified.photos} approved course photos and the chair portrait on ${verified.locales} languages.`);
}
