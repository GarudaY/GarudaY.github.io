import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { autopublishProduction, parseAutopublishArgs, selectProductionArtifact } from "./autopublish-production.mjs";

const commit = "f".repeat(40);
const artifact = { id: 2, runId: 1, name: "sonnenblume-production-" + commit, commit };
const prod = { schema: 1, source: "editorial", cmsSource: "production", registrations: [] };
const enabled = { apply: true, confirm: "sonnenblume-mg.com", backup: "private-backup" };

function artifactFixture() {
  return {
    id: 2, name: artifact.name, workflow_run: { id: 1 }, expired: false,
    size_in_bytes: 200, expires_at: "2027-01-01T00:00:00Z",
  };
}

test("autopublish accepts only a successful dispatch on source and its unexpired artifact", () => {
  const run = { conclusion: "success", event: "workflow_dispatch", headBranch: "source", databaseId: 1 };
  const now = Date.parse("2026-12-06");
  assert.deepEqual(selectProductionArtifact([run], { artifacts: [artifactFixture()] }, now), artifact);
  const select = (patch, entry) => selectProductionArtifact([{ ...run, ...patch }], { artifacts: [entry] }, now);
  assert.throws(() => select({ headBranch: "code" }, artifactFixture()), /expected workflow/);
  assert.throws(() => select({}, { ...artifactFixture(), workflow_run: { id: 999 } }), /ownership/);
  assert.throws(() => select({}, { ...artifactFixture(), expired: true }), /Expected one/);
  assert.throws(() => select({}, { ...artifactFixture(), size_in_bytes: 200_000_000 }), /size/);
});

test("production writes must be opt-in and domain-confirmed", () => {
  assert.deepEqual(parseAutopublishArgs(["--state", "private"]), { state: "private" });
  assert.throws(() => parseAutopublishArgs(["--state", "private", "--apply", "--backup", "copy"]), /confirm/);
  assert.throws(() => parseAutopublishArgs(["--state", "private", "--apply", "--confirm", "other.test"]), /confirm/);
});

async function fixture(t, { same = false } = {}) {
  const state = await mkdtemp(path.join(os.tmpdir(), "snb-autopublish-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  await mkdir(path.join(state, "base"));
  const actions = [];
  const dependencies = {
    environment: { SNB_FTPS_USER: "fixture-user", SNB_FTPS_PASSWORD: "fixture-password" },
    locate: async () => artifact,
    download: async () => actions.push("download"),
    verifyCandidate: async (_directory, input) => actions.push(input.expectedCommit),
    verifyCurrent: async () => actions.push("current live verified"),
    inspectRecovery: async () => ({ fresh: true, mailDns: { fixture: true } }),
    inspect: async (directory) => ({ content: prod,
      publication: { collections: { people: same || path.basename(directory) === "base" ? "before" : "after" } },
    }),
    refresh: async (input) => actions.push(input.mode ?? "dry run"),
  };
  return { state, actions, dependencies };
}

test("a dry run verifies both snapshots and never writes a publication pointer", async (t) => {
  const { state, actions, dependencies } = await fixture(t);
  assert.deepEqual(await autopublishProduction({ state }, dependencies), { status: "planned", runId: 1 });
  assert.deepEqual(actions, ["current live verified", "download", commit, "dry run"]);
  await assert.rejects(readFile(path.join(state, "current.json")), { code: "ENOENT" });
});

test("unchanged editorial content does not touch the live site or switch the baseline", async (t) => {
  const { state, actions, dependencies } = await fixture(t, { same: true });
  assert.deepEqual(await autopublishProduction({ state, ...enabled }, dependencies), { status: "unchanged", runId: 1 });
  assert.deepEqual(actions, ["current live verified", "download", commit]);
  assert.deepEqual(JSON.parse(await readFile(path.join(state, "current.json"), "utf8")), { package: "base", id: 2 });
  assert.deepEqual(await autopublishProduction({ state, ...enabled }, dependencies), { status: "current", runId: 1 });
});

test("missing recovery evidence leaves no pending mutation to recover", async (t) => {
  const { state, actions, dependencies } = await fixture(t);
  dependencies.inspectRecovery = async () => ({ fresh: false, mailDns: null });
  await assert.rejects(autopublishProduction({ state, ...enabled }, dependencies), /restore-tested/);
  assert.ok(!actions.includes("--apply"));
  await assert.rejects(readFile(path.join(state, "pending.json")), { code: "ENOENT" });
});

test("the verified apply records its new baseline and removes the journal only on success", async (t) => {
  const { state, dependencies } = await fixture(t);
  dependencies.refresh = async (input) => {
    assert.equal(input.mode, "--apply");
    const journal = JSON.parse(await readFile(path.join(state, "pending.json"), "utf8"));
    assert.equal(journal.next.package, path.basename(input.next));
  };
  await autopublishProduction({ state, ...enabled }, dependencies);
  const updated = JSON.parse(await readFile(path.join(state, "current.json"), "utf8"));
  assert.equal(updated.id, 2);
  assert.match(updated.package, /^package-[a-zA-Z0-9]{6}$/);
  await assert.rejects(readFile(path.join(state, "pending.json")), { code: "ENOENT" });
});

test("an interrupted refresh preserves its journal and blocks blind retry", async (t) => {
  const { state, dependencies } = await fixture(t);
  dependencies.refresh = async () => { throw new Error("simulated failure"); };
  await assert.rejects(autopublishProduction({ state, ...enabled }, dependencies), /simulated failure/);
  assert.equal(JSON.parse(await readFile(path.join(state, "pending.json"), "utf8")).previous.package, "base");
  await assert.rejects(readFile(path.join(state, "current.json")), { code: "ENOENT" });
  await assert.rejects(autopublishProduction({ state, ...enabled }, dependencies), /read-only reconciliation/);
});
