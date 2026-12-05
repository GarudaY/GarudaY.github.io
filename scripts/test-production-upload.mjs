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
import { cmsPublicationFile, cmsPublicationReceipt, publicCmsCollections } from "./cms-publication.mjs";
import { productionContentFile } from "./production-content.mjs";
import { cutoverRootFiles, cutoverRootPath } from "./production-legacy-paths.mjs";
import { verifyProductionPackage } from "./verify-production-cutover.mjs";
import { verifyProductionCmsPackage } from "./verify-production-cms-package.mjs";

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

test("the final release artifact rejects preview provenance and compares the six main-site feeds before publishing", async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "snb-production-cms-proof-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const source = await createExportFixture(fixture);
  const options = { source, destination: path.join(fixture, "package"), sourceCommit: "b".repeat(40) };
  const editable = { schema: 1, source: "editorial", registrations: [] };
  const metadata = path.join(source, productionContentFile);
  const feeds = new Map(publicCmsCollections.map((name) => [name, JSON.stringify({ schemaVersion: 1, items: [{ name }] })]));
  await writeFile(path.join(source, cmsPublicationFile), JSON.stringify(cmsPublicationReceipt(feeds)));
  for (const preview of [editable, { ...editable, cmsSource: "staging" }]) {
    await writeFile(metadata, JSON.stringify(preview));
    await assert.rejects(prepareProductionUpload({ ...options, requireProductionCms: true }), /not a release snapshot/);
  }
  await prepareProductionUpload(options);
  const noRequest = () => assert.fail("An invalid production package must not contact the server");
  await assert.rejects(verifyProductionCmsPackage(options.destination, { fetchImpl: noRequest }), /not a release snapshot/);

  await writeFile(metadata, JSON.stringify({ ...editable, cmsSource: "production" }));
  await prepareProductionUpload({ ...options, requireProductionCms: true });
  const verify = (fetchImpl, expectedCommit = options.sourceCommit) =>
    verifyProductionCmsPackage(options.destination, { fetchImpl, expectedCommit });
  await assert.rejects(verify(noRequest, "c".repeat(40)), /not built from the checked-out commit/);
  const requested = [];
  let edited;
  const operations = {
    "/sonnenblume/v1/contact": { methods: ["POST"] },
    "/sonnenblume/v1/registrations": { methods: ["GET", "POST"] },
    "/sonnenblume/v1/registrations/(?P<token>[a-f0-9]{64})": { methods: ["GET", "DELETE"] },
  };
  const fetchImpl = async (url, options) => {
    assert.equal(url.origin, "https://sonnenblume-mg.com");
    assert.equal(options.headers.Authorization, undefined);
    assert.equal(options.method, undefined);
    assert.equal(options.redirect, "error");
    if (url.pathname === "/wp-json/") return Response.json({ routes: operations });
    assert.equal(url.pathname, "/index.php");
    const [, name] = /^\/sonnenblume\/v1\/([^/]+)\/public$/.exec(url.searchParams.get("rest_route"));
    requested.push(name);
    const body = name === edited ? JSON.stringify({ schemaVersion: 1, items: [] }) : feeds.get(name);
    return new Response(body, { headers: { "content-type": "application/json" } });
  };
  assert.deepEqual(await verify(fetchImpl), { collections: 6, openRegistrations: 0 });
  assert.deepEqual(requested.sort(), [...publicCmsCollections].sort());
  edited = "updates";
  await assert.rejects(verify(fetchImpl), /updates \(published feed differs from package\)/);
  edited = undefined;
  delete operations["/sonnenblume/v1/contact"];
  await assert.rejects(verify(fetchImpl), /form routes are missing: POST \/sonnenblume\/v1\/contact/);
});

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
