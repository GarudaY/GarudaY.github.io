import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { buildBackupSummary } from "./backup-production.mjs";
import {
  cmsPublicationReceipt,
  publicCmsCollections,
  verifyProductionCms,
} from "./cms-publication.mjs";
import {
  productionDkimSelector,
  productionMailDnsFile,
  readProductionMailDns,
  verifyMailDnsContinuity,
} from "./production-mail-dns.mjs";
import {
  assertProductionCmsContent,
  assertProductionCmsEndpoint,
  describeProductionContent,
  productionCmsEndpoint,
  verifyProductionRegistrations,
} from "./production-content.mjs";
import { productionLegacyPaths, renderProductionApacheRules } from "./production-legacy-paths.mjs";
import {
  assertLegacyHomepageStillActive,
  inspectBackup,
  inspectInitialUploadRollback,
  missingWordPressOperations,
  runPreflight,
  verifyProductionPackage,
} from "./verify-production-cutover.mjs";

const gzipAsync = promisify(gzip);
const now = Date.parse("2026-09-26T12:00:00.000Z");

const registration = { slug: "workshop", capacity: 8, startsAt: "2027-01-25T16:00:00+01:00" };
const editorial = { schema: 1, source: "editorial", registrations: [registration] };
const siteUrl = "https://sonnenblume-mg.com";

test("staging verification requires the WordPress homepage still to respond before cutover", async () => {
  const legacy = async (url, options) => {
    assert.equal(url.toString(), siteUrl + "/");
    assert.equal(options.redirect, "manual");
    return new Response('<script src="/wp-content/plugins/example/app.js"></script>');
  };
  await assertLegacyHomepageStillActive(siteUrl, legacy);
  for (const response of [
    new Response("<h1>New static site</h1>"),
    new Response("", { status: 301, headers: { location: "/de/" } }),
  ]) {
    await assert.rejects(assertLegacyHomepageStillActive(siteUrl, async () => response), /old WordPress homepage is no longer active/);
  }
});
const mailBaseline = {
  schema: 2,
  domain: "sonnenblume-mg.com",
  capturedAt: new Date(now - 60_000).toISOString(),
  authorities: ["ns-a.example.test", "ns-b.example.test"],
  mx: [{ exchange: "mx.example.test", priority: 10 }],
  spf: "v=spf1 -all",
  dkim: { selector: productionDkimSelector, record: "v=DKIM1; k=rsa; p=QUJDRA==" },
  dmarc: "v=DMARC1; p=reject",
};

test("mail baseline comes from all authorities and tolerates DNS ordering and TXT fragmentation", async () => {
  const suffix = "_dmarc." + mailBaseline.domain;
  const dkimName = productionDkimSelector + "._domainkey." + mailBaseline.domain;
  const asked = [];
  const askedDkim = [];
  const fixture = (difference) => ({
    now: new Date(mailBaseline.capturedAt),
    findAuthorities: async (name) => {
      assert.equal(name, mailBaseline.domain);
      return ["NS-B.example.test.", "ns-a.example.test"];
    },
    findAddresses: async (name) => [name.startsWith("ns-a") ? "192.0.2.1" : "192.0.2.2"],
    createResolver: (ip) => ({
      resolveMx: async (name) => {
        asked.push(ip);
        assert.equal(name, mailBaseline.domain);
        return [{ exchange: "MX.EXAMPLE.TEST.", priority: 10 }];
      },
      resolveTxt: async (name) => {
        if (name === dkimName) {
          askedDkim.push(ip);
          if (difference === "missing") return [];
          if (difference === "revoked") return [["v=DKIM1; p="]];
          if (difference === "dkim" && ip.endsWith(".2")) return [["v=DKIM1; k=rsa; p=MTIzNA=="]];
          return ip.endsWith(".1") ? [["v=DKIM1; k=rsa; ", "p=QUJDRA=="]] : [[mailBaseline.dkim.record]];
        }
        if (name === suffix) return [[difference === "dmarc" && ip.endsWith(".2") ? "v=DMARC1; p=none" : "v=DMARC1; p=reject"]];
        assert.equal(name, mailBaseline.domain);
        return ip.endsWith(".1") ? [["v=spf1 ", "-all"], ["unrelated=txt"]] : [["v=spf1 -all"]];
      },
    }),
  });
  assert.deepEqual(await readProductionMailDns(fixture()), mailBaseline);
  assert.deepEqual(asked.sort(), ["192.0.2.1", "192.0.2.2"]);
  assert.deepEqual(askedDkim.sort(), ["192.0.2.1", "192.0.2.2"]);
  for (const field of ["dmarc", "dkim"]) {
    await assert.rejects(readProductionMailDns(fixture(field)), /authoritative production DNS servers disagree/i);
  }
  await assert.rejects(readProductionMailDns(fixture("missing")), /exactly one TXT record.*DKIM/);
  await assert.rejects(readProductionMailDns(fixture("revoked")), /DKIM record has no usable public key/);
});

test("cutover guard rejects changes in any mail DNS field without relying on record counts", () => {
  verifyMailDnsContinuity(mailBaseline, { ...mailBaseline, capturedAt: new Date(now).toISOString() });
  for (const [field, value] of [
    ["authorities", ["ns-a.example.test", "ns-c.example.test"]],
    ["mx", [{ exchange: "new-mx.example.test", priority: 10 }]],
    ["mx", [{ exchange: "mx.example.test", priority: 20 }]],
    ["spf", "v=spf1 ~all"],
    ["dkim", { ...mailBaseline.dkim, record: "v=DKIM1; k=rsa; p=MTIzNA==" }],
    ["dkim", { ...mailBaseline.dkim, selector: "previous-selector" }],
    ["dmarc", "v=DMARC1; p=none"],
  ]) {
    assert.throws(verifyMailDnsContinuity.bind(null, mailBaseline, { ...mailBaseline, [field]: value }),
      new RegExp("differs from the backup: " + field));
  }
  const { dkim, ...older } = mailBaseline;
  assert.ok(dkim);
  assert.throws(() => verifyMailDnsContinuity({ ...older, schema: 1 }, mailBaseline), /new authoritative mail DNS snapshot with DKIM/);
});

test("live editorial check requires all six snapshotted feeds even without event registrations", async () => {
  const bodies = new Map(publicCmsCollections.map((name) =>
    [name, JSON.stringify({ schemaVersion: 1, items: [{ id: name }] })],
  ));
  const receipt = cmsPublicationReceipt(bodies, new Date(now));
  const calls = new Set();
  const noRequest = () => assert.fail("Unexpected request without a valid receipt");
  await assert.rejects(verifyProductionCms(null, siteUrl, noRequest), /lacks a WordPress publication receipt/);
  await assert.rejects(verifyProductionCms({ ...receipt, collections: {} }, siteUrl, noRequest), /Invalid production WordPress publication receipt/);
  const probe = (different, missing) => async (url, options) => {
    assert.equal(url.origin, siteUrl);
    assert.equal(url.pathname, "/index.php");
    assert.equal(options.method ?? "GET", "GET");
    assert.equal(options.redirect, "error");
    const [, name] = url.searchParams.get("rest_route").match(/^\/sonnenblume\/v1\/([a-z]+)\/public$/);
    calls.add(name);
    if (missing === name) return Response.json({ code: "rest_no_route" }, { status: 404 });
    const payload = different === name ? '{"schemaVersion":1,"items":[]}' : bodies.get(name);
    return new Response(payload, { headers: { "Content-Type": "application/json; charset=UTF-8" } });
  };
  assert.equal(await verifyProductionCms(receipt, siteUrl, probe()), 6);
  assert.deepEqual([...calls].sort(), [...publicCmsCollections].sort());
  await assert.rejects(verifyProductionCms(receipt, siteUrl, probe("people", "partners")),
    /people \(published feed differs from package\).*partners \(not available as JSON \(HTTP 404\)\)/);
});

test("production metadata reflects registration forms actually rendered in both languages", async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "ukr-production-content-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const snapshot = {
    origin: "https://staging.sonnenblume-mg.com/index.php",
    events: { items: [{ ...registration, eventStatus: "upcoming" }] },
  };
  for (const locale of ["de", "uk"]) {
    const directory = path.join(fixture, locale, "events", registration.slug);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "index.html"), '<div id="event-registration"></div>');
  }
  assert.deepEqual(await describeProductionContent(snapshot, fixture), { ...editorial, cmsSource: "staging" });
  const release = await describeProductionContent({ ...snapshot, origin: productionCmsEndpoint }, fixture);
  assert.deepEqual(assertProductionCmsContent(release), { ...editorial, cmsSource: "production" });
  assert.throws(() => assertProductionCmsContent(editorial), /staging and older unlabelled packages/);
  assert.equal((await describeProductionContent({ ...snapshot, origin: "https://127.0.0.1:9443" }, fixture)).source, "rehearsal");
  await writeFile(path.join(fixture, "uk", "events", registration.slug, "index.html"), "No registration");
  await assert.rejects(describeProductionContent(snapshot, fixture), /differs by language/);
});

test("the production builder accepts only the public main-domain WordPress endpoint", () => {
  assert.doesNotThrow(() => assertProductionCmsEndpoint(productionCmsEndpoint));
  for (const endpoint of [undefined, "https://sonnenblume-mg.com", "https://staging.sonnenblume-mg.com/index.php", `${productionCmsEndpoint}?rest_route=override`]) {
    assert.throws(() => assertProductionCmsEndpoint(endpoint), /must use https:\/\/sonnenblume-mg\.com\/index\.php/);
  }
  for (const auth of [{ username: "staging" }, { password: "fixture-only" }]) {
    assert.throws(() => assertProductionCmsEndpoint(productionCmsEndpoint, auth), /must not use preview HTTP Basic credentials/);
  }
});

test("release gate checks live event parity and seat availability without submitting data", async () => {
  const calls = [];
  const probe = ({ event = {}, seatStatus = 200, remainingSeats = 0 } = {}) => async (url, options) => {
    assert.equal(url.origin, siteUrl);
    assert.equal(options.method ?? "GET", "GET");
    assert.equal(options.redirect, "error");
    calls.push(url.pathname + url.search);
    if (url.pathname.endsWith("/events/public")) {
      return Response.json({ schemaVersion: 1, items: [{ ...registration, eventStatus: "upcoming", startsAt: "2027-01-25T15:00:00Z", ...event }] });
    }
    return Response.json({ eventSlug: registration.slug, capacity: 8, remainingSeats }, { status: seatStatus });
  };
  const noRequest = () => assert.fail("Unexpected production request");
  await assert.rejects(verifyProductionRegistrations(null, siteUrl, noRequest), /fresh build/);
  await assert.rejects(verifyProductionRegistrations({ ...editorial, source: "rehearsal" }, siteUrl, noRequest), /fresh build/);
  assert.equal(await verifyProductionRegistrations({ ...editorial, registrations: [] }, siteUrl, noRequest), 0);
  assert.equal(await verifyProductionRegistrations(editorial, siteUrl, probe()), 1);
  assert.deepEqual(calls, ["/wp-json/sonnenblume/v1/events/public", "/wp-json/sonnenblume/v1/registrations?event=workshop"]);
  for (const event of [{ slug: "unknown" }, { capacity: 9 }, { startsAt: "2027-01-25" }, { eventStatus: "past" }]) {
    await assert.rejects(verifyProductionRegistrations(editorial, siteUrl, probe({ event })), /differs/);
  }
  await assert.rejects(verifyProductionRegistrations(editorial, siteUrl, probe({ seatStatus: 404 })), /HTTP 404/);
  await assert.rejects(verifyProductionRegistrations(editorial, siteUrl, probe({ remainingSeats: 9 })), /invalid availability/);
});

test("a core WordPress REST index alone cannot certify release form support", () => {
  assert.equal(
    missingWordPressOperations({ routes: { "/wp/v2/posts": {} } }).length,
    5,
  );
  const routes = {
    "/sonnenblume/v1/contact": { methods: ["POST"] },
    "/sonnenblume/v1/registrations": { methods: ["GET", "POST"] },
    "/sonnenblume/v1/registrations/(?P<token>[a-f0-9]{64})": {
      methods: ["GET"],
    },
  };
  assert.deepEqual(missingWordPressOperations({ routes }), [
    "DELETE /sonnenblume/v1/registrations/(?P<token>[a-f0-9]{64})",
  ]);
  routes["/sonnenblume/v1/registrations/(?P<token>[a-f0-9]{64})"].methods.push(
    "DELETE",
  );
  assert.deepEqual(missingWordPressOperations({ routes }), []);
});

async function createPackage(
  parent,
  generatedAt = new Date(now).toISOString(),
) {
  const directory = path.join(parent, "package");
  const webroot = path.join(directory, "webroot");
  const serverConfig = path.join(directory, "server-config");
  await mkdir(webroot, { recursive: true });
  await mkdir(path.join(webroot, "de"));
  await mkdir(serverConfig, { recursive: true });
  const html = Buffer.from("<h1>Production</h1>");
  const rules = Buffer.from("RewriteRule ^old/$ /de/ [R=301,L]");
  await writeFile(path.join(webroot, "de", "index.html"), html);
  await writeFile(path.join(serverConfig, "legacy-redirects.htaccess"), rules);
  const entry = (filePath, content) => ({
    path: filePath,
    bytes: content.length,
    sha256: createHash("sha256").update(content).digest("hex"),
  });
  await writeFile(
    path.join(directory, "production-upload-manifest.json"),
    JSON.stringify({
      schema: 1,
      siteUrl: "https://sonnenblume-mg.com",
      generatedAt,
      webroot: {
        files: 1,
        bytes: html.length,
        entries: [entry("de/index.html", html)],
      },
      serverConfig: [entry("legacy-redirects.htaccess", rules)],
    }),
  );
  return directory;
}

async function createBackup(parent, capturedAt = now, withSummary = false) {
  const directory = path.join(parent, "SONNENBLUME-private-backup-test");
  const wordpress = path.join(directory, "wordpress-files", "wp-content");
  await mkdir(wordpress, { recursive: true });
  const content = Buffer.from("<?php echo 'backup';");
  await writeFile(path.join(wordpress, "index.php"), content);
  const config = "<?php";
  await writeFile(path.join(directory, "wp-config.php"), config);
  const manifestPath = path.join(directory, "wordpress-files-manifest.json");
  const describe = (relative, bytes) => ({ path: relative, size: Buffer.byteLength(bytes), sha256: createHash("sha256").update(bytes).digest("hex") });
  const files = [describe("wp-content/index.php", content)];
  if (withSummary) {
    await writeFile(path.join(directory, "wordpress-files", "wp-config.php"), config);
    files.push(describe("wp-config.php", config));
  }
  await writeFile(
    manifestPath,
    JSON.stringify({
      host: "example.test",
      files,
      total_bytes: files.reduce((total, item) => total + item.size, 0),
    }),
  );
  const databasePath = path.join(directory, "database-2026-09-26.sql.gz");
  await writeFile(
    databasePath,
    await gzipAsync(withSummary ? fullBackupSql : "CREATE TABLE `wp_options` (`option_id` bigint);"),
  );
  const time = new Date(capturedAt);
  const { utimes } = await import("node:fs/promises");
  await utimes(manifestPath, time, time);
  await utimes(databasePath, time, time);
  if (withSummary) {
    const summary = await buildBackupSummary(directory, databasePath);
    await writeFile(path.join(directory, "backup-summary.json"), JSON.stringify({ ...summary, completedAt: time.toISOString() }));
  }
  return directory;
}

const fullBackupSql = ["options", ...Array.from({ length: 12 }, (_, index) => `test_${index}`)]
  .map((table) => `CREATE TABLE \`wp_${table}\` (\`id\` bigint);`).join("\n");

test("production package verification catches tampering", async () => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "ukr-cutover-package-"));
  try {
    const packageDirectory = await createPackage(fixture);
    const verified = await verifyProductionPackage(packageDirectory, { now });
    assert.equal(verified.files, 1);
    assert.equal(verified.fresh, true);
    await writeFile(
      path.join(packageDirectory, "webroot", "de", "index.html"),
      "tampered",
    );
    await assert.rejects(
      verifyProductionPackage(packageDirectory, { now }),
      /checksum mismatch/,
    );
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("backup inspection validates the database and rejects stale captures", async () => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "ukr-cutover-backup-"));
  try {
    const backupDirectory = await createBackup(fixture, now - 25 * 3_600_000);
    const backup = await inspectBackup(backupDirectory, {
      now,
      maxAgeHours: 24,
    });
    assert.equal(backup.files, 1);
    assert.equal(backup.fresh, false);
    assert.ok(backup.ageHours >= 25);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("backup inspection rejects a complete-looking directory marked incomplete", async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "ukr-cutover-marker-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const backup = await createBackup(fixture);
  await writeFile(path.join(backup, "INCOMPLETE.txt"), "verification pending");
  await assert.rejects(inspectBackup(backup, { now }), /marked incomplete/);
});

test("live backup inspection needs its summary and binds the SQL dump to the recorded hashes", async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "ukr-cutover-summary-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const legacy = await createBackup(path.join(fixture, "legacy"));
  await assert.rejects(inspectBackup(legacy, { now, requireSummary: true }), /requires a completed backup-summary/);
  const fresh = await createBackup(path.join(fixture, "fresh"), now, true);
  assert.equal((await inspectBackup(fresh, { now, requireSummary: true })).summaryVerified, true);
  await writeFile(path.join(fresh, "database-2026-09-26.sql.gz"), await gzipAsync(fullBackupSql.replaceAll("bigint", "varchar(50)")));
  await assert.rejects(inspectBackup(fresh, { now, requireSummary: true }), /summary mismatch: database(?:Bytes|Sha256)/);
});

test("backup binds the authoritative mail snapshot and cannot silently omit or swap it", async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "ukr-cutover-mail-dns-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const backup = await createBackup(fixture, now, true);
  const snapshotPath = path.join(backup, productionMailDnsFile);
  await writeFile(snapshotPath, JSON.stringify(mailBaseline));
  await assert.rejects(inspectBackup(backup, { now, requireSummary: true }), /summary mismatch: mailDnsSha256/);
  const summary = await buildBackupSummary(backup, path.join(backup, "database-2026-09-26.sql.gz"));
  await writeFile(path.join(backup, "backup-summary.json"), JSON.stringify({ ...summary, completedAt: new Date(now).toISOString() }));
  const checked = await inspectBackup(backup, { now, requireSummary: true });
  assert.deepEqual(checked.mailDns, mailBaseline);
  assert.equal(checked.capturedAt, mailBaseline.capturedAt);
  await writeFile(snapshotPath, JSON.stringify({ ...mailBaseline, dmarc: "v=DMARC1; p=none" }));
  await assert.rejects(inspectBackup(backup, { now, requireSummary: true }), /summary mismatch: mailDnsSha256/);
  await rm(snapshotPath);
  await assert.rejects(inspectBackup(backup, { now, requireSummary: true }), /summary mismatch: mailDnsSha256/);
});

test("live deploy requires a successful isolated restore bound to the exact backup", async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "ukr-cutover-restore-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const backup = await createBackup(fixture, now - 60_000, true);
  const options = { now, requireRestore: true };
  await assert.rejects(inspectBackup(backup, options), /successful isolated restore/);
  const summary = JSON.parse(await readFile(path.join(backup, "backup-summary.json"), "utf8"));
  const receipt = {
    verifiedAt: new Date(now).toISOString(),
    sourceDatabase: summary.database,
    sha256: summary.databaseSha256,
    tablesRestored: summary.databaseTables,
    tablesPassedCheck: summary.databaseTables,
    nonemptyCoreTables: 5,
    canonicalOptionsMatched: 2,
    isolation: "private Windows named pipe, TCP and events disabled",
    serverStopped: true,
    applicationRun: false,
    mailSent: false,
  };
  const receiptPath = path.join(backup, "database-restore-proof.json");
  for (const change of [
    { sha256: "0".repeat(64) },
    { tablesPassedCheck: summary.databaseTables - 1 },
    { serverStopped: false },
    { verifiedAt: new Date(now - 3_600_000).toISOString() },
    { isolation: "network enabled" },
  ]) {
    await writeFile(receiptPath, JSON.stringify({ ...receipt, ...change }));
    await assert.rejects(inspectBackup(backup, options), /restore proof does not verify this backup/);
  }
  await writeFile(receiptPath, JSON.stringify(receipt));
  assert.deepEqual((await inspectBackup(backup, options)).databaseRestore, {
    verifiedAt: receipt.verifiedAt, tables: summary.databaseTables,
  });
});

test("copying files with newer timestamps cannot make a recorded older backup fresh", async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "ukr-cutover-summary-age-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const backup = await createBackup(fixture, now - 25 * 3_600_000, true);
  const { utimes } = await import("node:fs/promises");
  for (const name of ["database-2026-09-26.sql.gz", "wordpress-files-manifest.json"]) {
    await utimes(path.join(backup, name), new Date(now), new Date(now));
  }
  assert.equal((await inspectBackup(backup, { now, requireSummary: true })).fresh, false);
});

test("backup inspection rejects an incomplete file tree", async () => {
  const fixture = await mkdtemp(
    path.join(os.tmpdir(), "ukr-cutover-incomplete-"),
  );
  try {
    const backupDirectory = await createBackup(fixture);
    await writeFile(
      path.join(backupDirectory, "wordpress-files", "wp-content", "index.php"),
      "short",
    );
    await assert.rejects(
      inspectBackup(backupDirectory, { now }),
      /Backup file size mismatch/,
    );
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("offline preflight is ready only with fresh package and backup", async () => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "ukr-cutover-report-"));
  try {
    const packageDirectory = await createPackage(fixture);
    const backupDirectory = await createBackup(fixture, now - 2 * 3_600_000);
    const ready = await runPreflight({
      packageDirectory,
      backupDirectory,
      live: false,
      now,
    });
    assert.equal(ready.summary.ready, true);
    assert.equal(ready.summary.block, 0);

    const stale = await runPreflight({
      packageDirectory,
      backupDirectory,
      live: false,
      now: now + 30 * 3_600_000,
    });
    assert.equal(stale.summary.ready, false);
    assert.equal(stale.summary.block, 2);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("initial upload rehearses .htaccess and blocks conflicting file and directory paths", async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "ukr-initial-upload-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const backup = path.join(fixture, "backup");
  const packageDirectory = path.join(fixture, "package");
  const server = path.join(packageDirectory, "server-config");
  const domain = "sonnenblume-mg.com";
  const localRoot = path.join(backup, "wordpress-files", domain);
  await mkdir(localRoot, { recursive: true });
  await mkdir(server, { recursive: true });
  const existing = "# BEGIN WordPress\nRewriteEngine On\n# END WordPress\n";
  const generated = renderProductionApacheRules((await productionLegacyPaths()).redirects);
  await writeFile(path.join(localRoot, ".htaccess"), existing);
  await writeFile(path.join(server, "legacy-redirects.htaccess"), generated);
  const sha = (value) => createHash("sha256").update(value).digest("hex");
  const files = [
    [`.htaccess`, existing], ["robots.txt", "as before"], ["uk", "legacy file"],
    ["documents/old.pdf", "legacy document"], ["index.html", "old index"],
  ].map(([relative, value]) => ({ path: `${domain}/${relative}`, size: Buffer.byteLength(value), sha256: sha(value) }));
  files.push({ path: "staging.sonnenblume-mg.com/de/index.html", size: 1, sha256: sha("!") });
  await writeFile(path.join(backup, "wordpress-files-manifest.json"), JSON.stringify({ files }));
  const options = { packageDirectory, backupDirectory: backup, wpConfigSource: `${domain}/wp-config.php` };
  const unchanged = { path: "robots.txt", bytes: 9, sha256: sha("as before") };
  const novel = { path: "de/index.html", bytes: 9, sha256: sha("new index") };
  assert.deepEqual(await inspectInitialUploadRollback({ ...options, entries: [unchanged, novel] }), {
    checked: 2, identical: 1, rollbackSha256: sha(existing),
  });
  const conflicts = ["uk/index.html", "documents", "index.html"].map((name) => ({ ...novel, path: name }));
  await assert.rejects(inspectInitialUploadRollback({ ...options, entries: conflicts }), /3 existing WordPress path.*uk\/index\.html, documents, index\.html/);
  await writeFile(path.join(server, "legacy-redirects.htaccess"), generated.replace(/^RewriteRule \^spenden.*\n/m, ""));
  await assert.rejects(inspectInitialUploadRollback({ ...options, entries: [novel] }), /rules do not match the current legacy redirect map/);
  await writeFile(path.join(server, "legacy-redirects.htaccess"), generated);
  await writeFile(path.join(localRoot, ".htaccess"), existing.replace("On", "No"));
  await assert.rejects(inspectInitialUploadRollback({ ...options, entries: [novel] }), /\.htaccess checksum does not match/);
});
