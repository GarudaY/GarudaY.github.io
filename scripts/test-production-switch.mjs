import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  findRollbackHtaccess,
  parseSwitchArguments,
  verifyCutoverLive,
} from "./switch-production.mjs";

test("production switch is dry-run by default and apply needs exact confirmation", () => {
  assert.equal(parseSwitchArguments([]).apply, false);
  assert.throws(
    () => parseSwitchArguments(["--apply"]),
    /--confirm sonnenblume-mg\.com/,
  );
  assert.equal(
    parseSwitchArguments(["--apply", "--confirm", "sonnenblume-mg.com"]).apply,
    true,
  );
  assert.equal(
    parseSwitchArguments(["--remote-root", "/sonnenblume-mg.com"]).remoteRoot,
    "/sonnenblume-mg.com",
  );
  assert.throws(
    () =>
      parseSwitchArguments(["--remote-root", "/staging.sonnenblume-mg.com"]),
    /Production remote root/,
  );
});

test("switch finds the production rollback file in both backup layouts", async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), "ukr-switch-backup-"));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const manifest = path.join(fixture, "wordpress-files-manifest.json");
  async function savePaths(paths) {
    await writeFile(
      manifest,
      JSON.stringify({ files: paths.map((path) => ({ path })) }),
    );
  }
  await savePaths(["wp-config.php", ".htaccess"]);
  assert.equal(
    await findRollbackHtaccess(fixture),
    path.join(fixture, "wordpress-files", ".htaccess"),
  );
  await savePaths([
    "staging.sonnenblume-mg.com/.htaccess",
    "sonnenblume-mg.com/wp-config.php",
    "sonnenblume-mg.com/.htaccess",
  ]);
  assert.equal(
    await findRollbackHtaccess(fixture),
    path.join(fixture, "wordpress-files", "sonnenblume-mg.com", ".htaccess"),
  );
  await savePaths([
    "staging.sonnenblume-mg.com/.htaccess",
    "sonnenblume-mg.com/wp-config.php",
  ]);
  await assert.rejects(findRollbackHtaccess(fixture), /production .htaccess/);
});

test("production switch verifies redirects and the application's WordPress endpoints", async () => {
  let routes = {
    "/sonnenblume/v1/contact": { methods: ["POST"] },
    "/sonnenblume/v1/registrations": { methods: ["GET", "POST"] },
    "/sonnenblume/v1/registrations/(?P<token>[a-f0-9]{64})": {
      methods: ["GET", "DELETE"],
    },
  };
  const fetchImpl = async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/")
      return new Response(null, {
        status: 301,
        headers: { location: "/de/" },
      });
    if (pathname === "/spenden/")
      return new Response(null, {
        status: 301,
        headers: { location: "/de/donate/" },
      });
    if (pathname === "/wp-json/") return Response.json({ routes });
    if (pathname === "/wp-admin/")
      return new Response(null, {
        status: 302,
        headers: { location: "/login" },
      });
    return new Response(null, { status: 404 });
  };
  assert.deepEqual(await verifyCutoverLive({ fetchImpl }), {
    root: 301,
    legacy: 301,
    api: 200,
    admin: 302,
  });
  routes = {};
  await assert.rejects(
    verifyCutoverLive({ fetchImpl }),
    /WordPress endpoints unavailable/,
  );
});

test("production switch verification rejects an unswitched root", async () => {
  const fetchImpl = async () => new Response("old WordPress", { status: 200 });
  await assert.rejects(verifyCutoverLive({ fetchImpl }), /did not redirect/);
});
