import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  checkRetiredPaths,
  planProductionArchive,
} from "./production-archive.mjs";
import { parseRefreshArguments } from "./refresh-production.mjs";
import { verifyClosedProductionRegistrations } from "./production-content.mjs";

const now = Date.parse("2026-11-24T12:00:00Z");

test("retiring an event also requires WordPress to stop taking new registrations", async () => {
  const origin = "https://sonnenblume-mg.com";
  const event = { slug: "closed-event", capacity: 2, startsAt: "2026-12-01" };
  const base = { schema: 1, source: "editorial", registrations: [event] };
  const next = { ...base, registrations: [] };
  const closed = async (url, options) => {
    assert.equal(
      url.href,
      `${origin}/wp-json/sonnenblume/v1/registrations?event=closed-event`,
    );
    assert.equal(options.method ?? "GET", "GET");
    return Response.json({ code: "event_unavailable" }, { status: 404 });
  };
  assert.equal(
    await verifyClosedProductionRegistrations(base, next, origin, closed),
    1,
  );
  assert.equal(
    await verifyClosedProductionRegistrations(base, base, origin, () =>
      assert.fail("Unchanged events must not be checked for closure"),
    ),
    0,
  );
  for (const status of [200, 404, 500]) {
    await assert.rejects(
      verifyClosedProductionRegistrations(base, next, origin, async () =>
        Response.json({}, { status }),
      ),
      /has not confirmed registration is closed/,
    );
  }
});

test("refresh defaults to no-write planning and requires exact authorization for mutations", () => {
  const pair = ["--previous", "previous", "--next", "next"];
  const dry = parseRefreshArguments(pair);
  assert.equal(dry.mode, undefined);
  assert.throws(
    () => parseRefreshArguments([...pair, "--apply"]),
    /--confirm sonnenblume-mg\.com/,
  );
  assert.throws(
    () =>
      parseRefreshArguments([
        ...pair,
        "--apply",
        "--confirm",
        "sonnenblume-mg.com",
      ]),
    /fresh --backup/,
  );
  assert.throws(
    () => parseRefreshArguments([...pair, "--recover", "--verify-published"]),
    /one refresh mode/,
  );
  assert.throws(
    () => parseRefreshArguments([...pair, "--remote-root", "/other-site"]),
    /Invalid production webroot/,
  );
  const recover = parseRefreshArguments([
    ...pair,
    "--recover",
    "--confirm",
    "sonnenblume-mg.com",
  ]);
  assert.equal(recover.mode, "--recover");
});
const goneImage = `cms-media/${"a".repeat(64)}.webp`;
const sharedImage = `cms-media/${"b".repeat(64)}.webp`;
const detailFiles = [
  "index.html",
  "index.txt",
  "__next.$d$locale/events/$d$slug/__PAGE__.txt",
];
const archivedFiles = ["de", "uk"].flatMap((locale) =>
  detailFiles.map((file) => `${locale}/events/archived-event/${file}`),
);

async function makePackage(
  directory,
  names,
  generatedAt,
  source = "editorial",
) {
  const addFile = async (folder, name, value) => {
    const target = path.join(directory, folder, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, value);
    return {
      path: name,
      bytes: Buffer.byteLength(value),
      sha256: createHash("sha256").update(value).digest("hex"),
    };
  };
  const entries = await Promise.all(
    names.map((name) => addFile("webroot", name, name)),
  );
  const content = JSON.stringify({ schema: 1, source, registrations: [] });
  const marker = await addFile(
    "server-config",
    ".production-content.json",
    content,
  );
  await writeFile(
    path.join(directory, "production-upload-manifest.json"),
    JSON.stringify({
      schema: 1,
      siteUrl: "https://sonnenblume-mg.com",
      generatedAt: new Date(generatedAt).toISOString(),
      webroot: {
        entries,
        files: entries.length,
        bytes: entries.reduce((sum, { bytes }) => sum + bytes, 0),
      },
      serverConfig: [marker],
    }),
  );
}

test("archive audit covers both locales, navigation payloads and orphaned CMS media", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ukr-archive-audit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = path.join(root, "previous");
  const next = path.join(root, "next");
  const keep = [
    "de/events/index.html",
    "uk/events/retained/index.html",
    sharedImage,
  ];
  await makePackage(
    previous,
    [
      ...keep,
      ...archivedFiles,
      goneImage,
      "_next/static/chunks/old.js",
      "wp-content/uploads/unrelated.jpg",
    ],
    now - 48 * 3_600_000,
  );
  await makePackage(next, [...keep, "uk/events/new-event/index.html"], now);
  const plan = await planProductionArchive(previous, next, { now });
  assert.equal(plan.editorial, true);
  assert.deepEqual(
    plan.retiredFiles.map(({ path }) => path).sort(),
    [...archivedFiles, goneImage].sort(),
  );
  assert.equal(plan.retainedFiles, 2);
  assert.ok(plan.retiredPaths.includes("/de/events/archived-event/"));
  assert.ok(plan.retiredPaths.includes("/uk/events/archived-event/index.txt"));
  assert.ok(
    plan.retiredPaths.includes(
      "/uk/events/archived-event/__next.%24d%24locale/events/%24d%24slug/__PAGE__.txt",
    ),
  );
  assert.ok(plan.retiredPaths.includes(`/${goneImage}`));
  await assert.rejects(
    planProductionArchive(next, previous, { now }),
    /must be newer/,
  );
  await writeFile(
    path.join(previous, "webroot", archivedFiles[0]),
    "different",
  );
  await assert.rejects(
    planProductionArchive(previous, next, { now }),
    /checksum mismatch/,
  );
});

test("archive HTTP audit fails if the HTML, navigation payload or image still responds", async () => {
  const paths = [
    "/de/events/archived/",
    "/de/events/archived/index.txt",
    `/${goneImage}`,
    "/uk/events/archived/",
    "/uk/events/archived/index.txt",
  ];
  const statuses = new Map(
    paths.map((value, index) => [value, [404, 200, 410, 301, 500][index]]),
  );
  const results = await checkRetiredPaths(paths, {
    fetchImpl: async (url, options) => {
      assert.equal(url.origin, "https://sonnenblume-mg.com");
      assert.equal(options.method ?? "GET", "GET");
      assert.equal(options.redirect, "manual");
      return new Response(null, { status: statuses.get(url.pathname) });
    },
  });
  assert.deepEqual(
    results.map(({ missing }) => missing),
    [true, false, true, false, false],
  );
  const noRequests = () => assert.fail("unexpected request");
  await assert.rejects(
    checkRetiredPaths(["//example.com/de/events/archived/"], {
      fetchImpl: noRequests,
    }),
    /invalid production path/,
  );
  await assert.rejects(
    checkRetiredPaths(["/wp-admin/"], { fetchImpl: noRequests }),
    /limited to managed content/,
  );
});
