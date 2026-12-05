import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { readLegacyRedirectConfiguration } from "./legacy-redirects.mjs";
import { mergeHtaccess } from "./merge-production-htaccess.mjs";
import { cutoverRootFiles, verifyLegacyHttpRedirects } from "./production-legacy-paths.mjs";
import { verifyRemoteSamples } from "./stage-production.mjs";
import { verifyProductionPackage } from "./verify-production-cutover.mjs";

// Only synthetic WordPress files are used. No hosting credentials or live backups
// enter this check. DirectoryIndex order intentionally includes index.html first.
const legacyHtaccess = `# BEGIN WordPress
<IfModule mod_rewrite.c>
RewriteEngine On
RewriteRule .* - [E=HTTP_AUTHORIZATION:%{HTTP:Authorization}]
RewriteBase /
RewriteRule ^index\.php$ - [L]
RewriteCond %{REQUEST_FILENAME} !-f
RewriteCond %{REQUEST_FILENAME} !-d
RewriteRule . /index.php [L]
</IfModule>
# END WordPress
`;
const packageDirectory = path.resolve(process.argv[2] ?? ".production-upload");
const executable = process.env.SNB_APACHE_HTTPD ?? "/usr/sbin/apache2";
const modules = process.env.SNB_APACHE_MODULES ?? "/usr/lib/apache2/modules";
assert.ok(process.platform === "linux" && process.getuid() !== 0, "Run this disposable Apache test as a non-root Linux user.");
await verifyProductionPackage(packageDirectory);
const redirects = (await readLegacyRedirectConfiguration()).redirects;
const rules = await readFile(path.join(packageDirectory, "server-config", "legacy-redirects.htaccess"), "utf8");
const scratch = await mkdtemp(path.join(os.tmpdir(), "snb-apache-cutover-"));
let server;
let stderr = "";
let processError;
const old = "Synthetic WordPress front controller";
try {
  const webroot = path.join(scratch, "webroot");
  await cp(path.join(packageDirectory, "webroot"), webroot, { recursive: true, errorOnExist: true });
  const accessFile = path.join(webroot, ".htaccess");
  await writeFile(accessFile, legacyHtaccess, { flag: "wx" });
  await writeFile(path.join(webroot, "index.php"), old, { flag: "wx" });
  await mkdir(path.join(webroot, "wp-admin"));
  await writeFile(path.join(webroot, "wp-admin", "index.php"), "Synthetic administration");
  await mkdir(path.join(webroot, "wp-content"));
  await writeFile(path.join(webroot, "wp-content", "survives.css"), "/* Synthetic local file */");
  const oldRobots = "# Synthetic existing robots.txt";
  await writeFile(path.join(webroot, "robots.txt"), oldRobots, { flag: "wx" });

  const port = await new Promise((resolve, reject) => {
    const locator = createServer();
    locator.once("error", reject);
    locator.listen(0, "127.0.0.1", () => {
      const { port: bound } = locator.address();
      locator.close((error) => error ? reject(error) : resolve(bound));
    });
  });
  const origin = "http://127.0.0.1:" + port;
  const config = path.join(scratch, "httpd.conf");
  const errorLog = path.join(scratch, "error.log");
  await writeFile(config, `ServerRoot "${scratch}"
Listen 127.0.0.1:${port}
ServerName 127.0.0.1
PidFile "${scratch}/httpd.pid"
ErrorLog "${errorLog}"
LogLevel warn
LoadModule mpm_event_module "${modules}/mod_mpm_event.so"
LoadModule authz_core_module "${modules}/mod_authz_core.so"
LoadModule dir_module "${modules}/mod_dir.so"
LoadModule rewrite_module "${modules}/mod_rewrite.so"
DocumentRoot "${webroot}"
DirectoryIndex index.html index.php
<Directory "${webroot}">
    Options FollowSymLinks
    AllowOverride All
    Require all granted
</Directory>
`, "utf8");
  execFileSync(executable, ["-f", config, "-t"], { cwd: scratch, stdio: "pipe" });
  server = spawn(executable, ["-f", config, "-X"], { cwd: scratch, stdio: ["ignore", "ignore", "pipe"] });
  server.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-6000); });
  server.once("error", (e) => { processError = e; });
  const get = async (relative) => {
    const url = new URL(relative, origin);
    assert.equal(url.origin, origin);
    const result = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(6000) });
    const body = await result.text();
    return { status: result.status, location: result.headers.get("location"), body };
  };
  for (let attempt = 0;; attempt += 1) {
    if (processError || server.exitCode !== null || attempt >= 40) {
      throw new Error("Apache did not start: " + (processError?.message ?? stderr));
    }
    try { await get("/"); break; } catch { await delay(100); }
  }

  async function checkOldPages(label) {
    for (const { source } of redirects) {
      assert.deepEqual(await get(source), { status: 200, location: null, body: old }, label + ": " + source);
    }
  }
  async function checkOldMetadata() {
    assert.equal((await get("/robots.txt")).body, oldRobots);
    assert.equal((await get("/sitemap.xml")).body, old);
    assert.equal((await get("/favicon.ico")).body, old);
  }
  await checkOldPages("new files uploaded, old WordPress still serving");
  await checkOldMetadata();
  await verifyRemoteSamples(packageDirectory, { siteUrl: origin });
  await writeFile(accessFile, mergeHtaccess(legacyHtaccess, rules));
  assert.equal(await verifyLegacyHttpRedirects(origin), redirects.length);
  for (const { source, target } of redirects) {
    const result = await get(source);
    assert.equal(result.status, 301, source);
    const expected = new URL(target, origin);
    const location = new URL(result.location, origin);
    assert.equal(location.href, expected.href, "wrong redirect: " + source);
    assert.equal((await get(location)).status, 200, "redirect does not land on a public file: " + target);
  }
  assert.equal((await get("/wp-json/")).body, old);
  assert.equal((await get("/index.php?rest_route=/sonnenblume/v1/events/public")).body, old);
  assert.equal((await get("/wp-admin/")).body, "Synthetic administration");
  assert.equal((await get("/wp-content/survives.css")).body, "/* Synthetic local file */");
  for (const locale of ["de", "uk"]) {
    const result = await get("/" + locale + "/");
    assert.equal(result.status, 200);
    assert.match(result.body, /<html\b/i);
    assert.notEqual(result.body, old);
  }
  const switched = await verifyRemoteSamples(packageDirectory, { siteUrl: origin, switched: true });
  assert.ok(cutoverRootFiles.every((name) => switched.includes("/" + name)));
  await writeFile(accessFile, legacyHtaccess);
  await checkOldPages("old WordPress after routing rollback");
  await checkOldMetadata();
  console.log("Apache verified " + redirects.length + " URLs before cutover, after HTTP 301 redirects, and after rollback; both locales, root metadata and WordPress routes survived.");
} catch (error) {
  const errorDetails = await readFile(path.join(scratch, "error.log"), "utf8").catch(() => "");
  if (errorDetails) console.error(errorDetails.slice(-6000));
  if (stderr) console.error(stderr);
  throw error;
} finally {
  if (server && server.exitCode === null && server.signalCode === null && server.pid) {
    const exited = new Promise((resolve) => server.once("exit", resolve));
    server.kill("SIGTERM");
    await Promise.race([exited, delay(2500)]);
    if (server.exitCode === null && server.signalCode === null) {
      server.kill("SIGKILL");
      await exited;
    }
  }
  await rm(scratch, { recursive: true, force: true });
}
