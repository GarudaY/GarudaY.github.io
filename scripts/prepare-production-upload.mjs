import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { verifyProductionExport } from "./verify-production-export.mjs";
import { assertProductionCmsContent, productionContentFile, validateProductionContent } from "./production-content.mjs";
import {
  cutoverRootDirectory,
  cutoverRootFiles,
  cutoverRootPath,
  productionLegacyPaths,
  renderProductionApacheRules,
} from "./production-legacy-paths.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const defaultSource = path.join(root, ".pages-out");
const defaultDestination = path.join(root, ".production-upload");
const excludedTopLevel = new Set([
  ".github",
  ".nojekyll",
  "legacy-redirects.htaccess",
  productionContentFile,
]);
const protectedWordPressPaths = new Set([
  ".htaccess",
  "index.php",
  "wp-admin",
  "wp-content",
  "wp-includes",
  "wp-json",
  "wp-config.php",
  "wp-load.php",
  "wp-login.php",
]);

function assertGeneratedDirectory(destination) {
  const allowedRoots = [root, path.resolve(os.tmpdir())];
  const allowed = allowedRoots.some((allowedRoot) => {
    const relative = path.relative(allowedRoot, destination);
    return relative && !relative.startsWith("..") && !path.isAbsolute(relative);
  });
  if (!allowed) {
    throw new Error(
      `Refusing to replace unsafe package directory: ${destination}`,
    );
  }
}

async function copyTree(source, destination, legacy, relative = "") {
  const copied = [];
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
    if (!relative && excludedTopLevel.has(entry.name)) continue;
    if (legacy.fallbacks.has(childRelative.toLowerCase())) continue;
    if (!relative && entry.name.toLowerCase() === cutoverRootDirectory) {
      throw new Error(`Static export collides with reserved staging directory: ${entry.name}`);
    }
    if (!relative && protectedWordPressPaths.has(entry.name.toLowerCase())) {
      throw new Error(
        `Static export collides with protected WordPress path: ${entry.name}`,
      );
    }
    const sourcePath = path.join(source, entry.name);
    const destinationPath = path.join(destination, entry.name);
    if (!relative && entry.isFile() && cutoverRootFiles.includes(entry.name)) {
      const stagedPath = cutoverRootPath(entry.name);
      await mkdir(path.join(destination, cutoverRootDirectory), { recursive: true });
      await copyFile(sourcePath, path.join(destination, stagedPath));
      copied.push(stagedPath);
    } else if (entry.isDirectory()) {
      copied.push(
        ...(await copyTree(sourcePath, destinationPath, legacy, childRelative)),
      );
    } else if (entry.isFile()) {
      legacy.assertSafe(childRelative);
      await mkdir(destination, { recursive: true });
      await copyFile(sourcePath, destinationPath);
      copied.push(childRelative.replaceAll("\\", "/"));
    }
  }
  return copied;
}

async function describeFile(base, relative) {
  const absolute = path.join(base, ...relative.split("/"));
  const [content, metadata] = await Promise.all([
    readFile(absolute),
    stat(absolute),
  ]);
  return {
    path: relative,
    bytes: metadata.size,
    sha256: createHash("sha256").update(content).digest("hex"),
  };
}

export async function prepareProductionUpload({
  source = defaultSource,
  destination = defaultDestination,
  siteUrl = process.env.NEXT_PUBLIC_SITE_URL || "https://sonnenblume-mg.com",
  apiMode = process.env.NEXT_PUBLIC_API_MODE || "wordpress",
  requireEditorial = process.env.SNB_REQUIRE_EDITORIAL_CONTENT === "1",
  requireProductionCms = process.env.SNB_REQUIRE_PRODUCTION_CMS === "1",
  sourceCommit = process.env.SNB_PRODUCTION_SOURCE_COMMIT,
} = {}) {
  source = path.resolve(source);
  destination = path.resolve(destination);
  assertGeneratedDirectory(destination);
  if (sourceCommit !== undefined && (typeof sourceCommit !== "string" || !/^[a-f0-9]{40}$/.test(sourceCommit))) {
    throw new Error("Invalid production source commit; use the full checked-out Git SHA");
  }
  if (!(await verifyProductionExport(source, siteUrl, apiMode))) {
    throw new Error("A preview export cannot be packaged for production.");
  }
  const metadata = await readFile(path.join(source, productionContentFile), "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  const content = metadata === null ? null : validateProductionContent(JSON.parse(metadata));
  if (requireEditorial && content?.source !== "editorial") {
    throw new Error("A fresh build from the association's editorial WordPress is required.");
  }
  if (requireProductionCms) assertProductionCmsContent(content);

  await rm(destination, { recursive: true, force: true });
  const webroot = path.join(destination, "webroot");
  const serverConfig = path.join(destination, "server-config");
  const legacy = await productionLegacyPaths();
  const files = await copyTree(source, webroot, legacy);
  await mkdir(serverConfig, { recursive: true });
  await writeFile(
    path.join(serverConfig, "legacy-redirects.htaccess"),
    renderProductionApacheRules(legacy.redirects), "utf8",
  );
  await copyFile(
    path.join(root, "scripts", "merge-production-htaccess.mjs"),
    path.join(serverConfig, "merge-production-htaccess.mjs"),
  );

  const described = [];
  for (const relative of files.sort()) {
    described.push(await describeFile(webroot, relative));
  }
  const legacyRules = await describeFile(
    serverConfig,
    "legacy-redirects.htaccess",
  );
  const htaccessMergeTool = await describeFile(
    serverConfig,
    "merge-production-htaccess.mjs",
  );
  const serverEntries = [legacyRules, htaccessMergeTool];
  if (metadata !== null) {
    await writeFile(path.join(serverConfig, productionContentFile), metadata, "utf8");
    serverEntries.push(await describeFile(serverConfig, productionContentFile));
  }
  const totalBytes = described.reduce((sum, item) => sum + item.bytes, 0);
  const manifest = {
    schema: 1,
    siteUrl: siteUrl.replace(/\/$/, ""),
    generatedAt: new Date().toISOString(),
    ...(sourceCommit === undefined ? {} : { sourceCommit }),
    webroot: {
      files: described.length,
      bytes: totalBytes,
      entries: described,
    },
    serverConfig: serverEntries,
  };
  await writeFile(
    path.join(destination, "production-upload-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    path.join(destination, "README.txt"),
    [
      "SONNENBLUME production upload package",
      "",
      "1. Create and verify a fresh WordPress files + database backup before changing production.",
      "2. Upload only the CONTENTS of webroot/; do not delete existing WordPress files or directories.",
      "   Root index.html and legacy HTML fallbacks are intentionally excluded: Apache redirects those addresses only after the switch.",
      "   Keep snb-cutover-root/ intact: robots.txt, sitemap.xml and favicon.ico become public at their standard URLs only after the switch.",
      "3. Download the current production .htaccess and keep the untouched file as part of the rollback backup.",
      "4. Create a separate preview without overwriting either input:",
      "   node server-config/merge-production-htaccess.mjs --current <downloaded-.htaccess> --rules server-config/legacy-redirects.htaccess --output <merged-preview.htaccess>",
      "5. Review the diff before uploading the preview. The helper preserves the WordPress rewrite block byte-for-byte.",
      "6. Never replace wp-config.php, wp-admin/, wp-content/, wp-includes/ or the WordPress rewrite block.",
      "7. Verify /de/, /uk/, /wp-admin/, /wp-json/, forms, QR, old URLs and rollback before approval.",
      "",
    ].join("\n"),
    "utf8",
  );
  return { destination, files: described.length, bytes: totalBytes };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = await prepareProductionUpload();
  console.log(
    `Production upload package prepared at ${result.destination}: ` +
      `${result.files} webroot files, ${result.bytes} bytes.`,
  );
}
