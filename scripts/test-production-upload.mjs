import assert from "node:assert/strict";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  renderApacheLegacyRedirects,
  validateLegacyRedirectConfiguration,
} from "./legacy-redirects.mjs";
import { prepareProductionUpload } from "./prepare-production-upload.mjs";
import { productionContentFile } from "./production-content.mjs";
import { cutoverRootFiles, cutoverRootPath } from "./production-legacy-paths.mjs";
import { verifyProductionPackage } from "./verify-production-cutover.mjs";

async function createExportFixture(parent) {
  const source = path.join(parent, "export");
  const legacy = await validateLegacyRedirectConfiguration();
  await mkdir(path.join(source, "de"), { recursive: true });
  await mkdir(path.join(source, "_next"), { recursive: true });
  await mkdir(path.join(source, ".github"), { recursive: true });
  await mkdir(path.join(source, "spenden"), { recursive: true });
  await writeFile(
    path.join(source, "robots.txt"),
    "User-Agent: *\nAllow: /\n\nSitemap: https://sonnenblume-mg.com/sitemap.xml\n",
  );
  await writeFile(
    path.join(source, "sitemap.xml"),
    "<urlset><url><loc>https://sonnenblume-mg.com/de/</loc></url></urlset>",
  );
  await writeFile(
    path.join(source, "de", "index.html"),
    '<link rel="canonical" href="https://sonnenblume-mg.com/de/">',
  );
  await writeFile(
    path.join(source, "_next", "client.js"),
    '"/wp-json/sonnenblume/v1/contact";"/wp-json/sonnenblume/v1/registrations";',
  );
  await writeFile(
    path.join(source, "legacy-redirects.htaccess"),
    renderApacheLegacyRedirects(legacy.redirects),
  );
  await writeFile(path.join(source, ".nojekyll"), "");
  await writeFile(path.join(source, "favicon.ico"), "site icon");
  await writeFile(path.join(source, "index.html"), "<h1>Preview redirect for static hosts only</h1>");
  await writeFile(path.join(source, "spenden", "index.html"), "<h1>Preview fallback for static hosts only</h1>");
  await writeFile(path.join(source, ".github", "workflow.yml"), "preview only");
  return source;
}

test("production package separates webroot from server configuration", async () => {
  const fixture = await mkdtemp(
    path.join(os.tmpdir(), "ukr-production-package-"),
  );
  try {
    const source = await createExportFixture(fixture);
    const destination = path.join(fixture, "package");
    const content = { schema: 1, source: "rehearsal", registrations: [] };
    await writeFile(path.join(source, productionContentFile), JSON.stringify(content));
    await assert.rejects(
      prepareProductionUpload({ source, destination, requireEditorial: true }),
      /editorial WordPress is required/,
    );
    await assert.rejects(
      prepareProductionUpload({ source, destination, sourceCommit: "code" }),
      /Invalid production source commit/,
    );
    const sourceCommit = "a".repeat(40);
    const result = await prepareProductionUpload({ source, destination, sourceCommit });
    assert.equal(result.files, 5);
    await access(path.join(source, "index.html"));
    await access(path.join(source, "spenden", "index.html"));
    await assert.rejects(access(path.join(destination, "webroot", "index.html")));
    await assert.rejects(access(path.join(destination, "webroot", "spenden")));
    await access(path.join(destination, "webroot", "de", "index.html"));
    await access(
      path.join(destination, "server-config", "legacy-redirects.htaccess"),
    );
    await access(
      path.join(destination, "server-config", "merge-production-htaccess.mjs"),
    );
    await assert.rejects(access(path.join(destination, "webroot", ".github")));
    await assert.rejects(
      access(path.join(destination, "webroot", ".nojekyll")),
    );
    await assert.rejects(
      access(path.join(destination, "webroot", "legacy-redirects.htaccess")),
    );
    await assert.rejects(access(path.join(destination, "webroot", productionContentFile)));
    const manifest = JSON.parse(
      await readFile(
        path.join(destination, "production-upload-manifest.json"),
        "utf8",
      ),
    );
    assert.equal(manifest.webroot.files, 5);
    for (const name of cutoverRootFiles) {
      await assert.rejects(access(path.join(destination, "webroot", name)));
      const stagedPath = cutoverRootPath(name);
      assert.deepEqual(await readFile(path.join(destination, "webroot", stagedPath)), await readFile(path.join(source, name)));
      assert.ok(manifest.webroot.entries.some((item) => item.path === stagedPath));
    }
    assert.equal(manifest.sourceCommit, sourceCommit);
    assert.deepEqual(
      manifest.serverConfig.map((entry) => entry.path),
      ["legacy-redirects.htaccess", "merge-production-htaccess.mjs", productionContentFile],
    );
    assert.ok(
      manifest.serverConfig.every((entry) =>
        /^[a-f0-9]{64}$/.test(entry.sha256),
      ),
    );
    assert.ok(
      manifest.webroot.entries.every((entry) =>
        /^[a-f0-9]{64}$/.test(entry.sha256),
      ),
    );
    const verified = await verifyProductionPackage(destination);
    assert.deepEqual(verified.content, content);
    assert.equal(verified.sourceCommit, sourceCommit);
    const manifestPath = path.join(destination, "production-upload-manifest.json");
    await writeFile(manifestPath, JSON.stringify({ ...manifest, sourceCommit: "not-a-commit" }));
    await assert.rejects(verifyProductionPackage(destination), /Invalid production package source commit/);
    await writeFile(manifestPath, JSON.stringify(manifest));
    await writeFile(path.join(destination, "server-config", productionContentFile), JSON.stringify({ ...content, source: "editorial" }));
    await assert.rejects(verifyProductionPackage(destination), /checksum mismatch/);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("production package rejects non-fallback files beneath a legacy WordPress address", async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "ukr-production-legacy-collision-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const source = await createExportFixture(fixture);
  await writeFile(path.join(source, "spenden", "other.txt"), "not a fallback");
  await assert.rejects(prepareProductionUpload({ source, destination: path.join(fixture, "package") }),
    /could shadow an active WordPress address: spenden\/other\.txt/);
});

test("production package refuses WordPress path collisions", async () => {
  const fixture = await mkdtemp(
    path.join(os.tmpdir(), "ukr-production-collision-"),
  );
  try {
    const source = await createExportFixture(fixture);
    await mkdir(path.join(source, "wp-admin"));
    await assert.rejects(
      prepareProductionUpload({
        source,
        destination: path.join(fixture, "package"),
      }),
      /collides with protected WordPress path: wp-admin/,
    );
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
