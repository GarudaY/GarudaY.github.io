import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { refreshProduction } from "./refresh-production.mjs";
import { verifyCutoverLive } from "./switch-production.mjs";
import { verifyRemoteSamples } from "./stage-production.mjs";
import { verifyProductionCmsPackage } from "./verify-production-cms-package.mjs";
import { inspectBackup, verifyProductionPackage } from "./verify-production-cutover.mjs";
import { assertProductionCmsContent } from "./production-content.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const repo = "GarudaY/GarudaY.github.io";
const workflow = "production-cms-manual.yml";
const site = "sonnenblume-mg.com";
const exec = promisify(execFile);
const packageRef = /^(base|package-[a-zA-Z0-9]{6})$/;
const artifactName = /^sonnenblume-production-([a-f0-9]{40})$/;

export function parseAutopublishArgs(args) {
  const parsed = {};
  const options = { "--state": "state", "--backup": "backup", "--confirm": "confirm" };
  for (let i = 0; i < args.length; i++) {
    const option = args[i];
    if (option === "--apply" && !parsed.apply) parsed.apply = true;
    else if (Object.hasOwn(options, option) && !parsed[options[option]]) {
      const value = args[++i];
      if (!value || value.startsWith("--")) throw new Error(`Missing value for ${option}`);
      parsed[options[option]] = value;
    } else throw new Error("Unrecognized or repeated argument");
  }
  if (!parsed.state) throw new Error("Specify a private --state directory");
  if (parsed.apply && (!parsed.backup || parsed.confirm !== site)) {
    throw new Error(`Writes require --backup and --confirm ${site}`);
  }
  if (!parsed.apply && (parsed.backup || parsed.confirm)) throw new Error("Use --apply to supply a backup or confirmation");
  return parsed;
}

export function selectProductionArtifact(runs, artifacts, now = Date.now()) {
  const run = runs[0];
  if (!run || run.conclusion !== "success" || run.event !== "workflow_dispatch"
      || run.headBranch !== "source" || !Number.isSafeInteger(run.databaseId) || run.databaseId <= 0) {
    throw new Error("No successful content build from the expected workflow on source");
  }
  const list = artifacts?.artifacts;
  if (!Array.isArray(list)) throw new Error("Invalid workflow artifact list");
  const matches = list.filter((entry) => !entry.expired && artifactName.test(entry.name));
  if (matches.length !== 1) throw new Error("Expected one verified production artifact in the latest successful run");
  const entry = matches[0];
  if (!Number.isSafeInteger(entry.id) || entry.id <= 0
      || !Number.isSafeInteger(entry.size_in_bytes) || entry.size_in_bytes <= 0 || entry.size_in_bytes > 150_000_000
      || !Number.isFinite(Date.parse(entry.expires_at)) || Date.parse(entry.expires_at) <= now
      || entry.workflow_run?.id !== run.databaseId) {
    throw new Error("Artifact ownership, size or expiry is not verified");
  }
  return { id: entry.id, runId: run.databaseId, name: entry.name, commit: artifactName.exec(entry.name)[1] };
}

async function github(args, environment) {
  const token = environment.SNB_AUTOPUBLISH_ACTIONS_READ_TOKEN;
  if (!/^github_pat_[a-zA-Z0-9_]{20,200}$/.test(token ?? "")) throw new Error("A dedicated Actions-read token is required");
  // Capture errors and expose only a generic failure; only this child gets the token.
  const env = Object.fromEntries(Object.entries(environment).filter(([key]) =>
    !/^(?:GITHUB_|GH_|SNB_|SMTP_|WORDPRESS_)/i.test(key)));
  try {
    const { stdout } = await exec("gh", args, {
      env: { ...env, GH_TOKEN: token, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
      timeout: 90_000, maxBuffer: 1_000_000, windowsHide: true,
    });
    return stdout;
  } catch {
    throw new Error("GitHub rejected the read-only request or the artifact download did not complete");
  }
}

async function findArtifact(environment) {
  const runs = JSON.parse(await github(["run", "list", "--repo", repo, "--workflow", workflow,
    "--branch", "source", "--event", "workflow_dispatch", "--status", "success", "--limit", "1",
    "--json", "databaseId,event,conclusion,headBranch"], environment));
  if (!Array.isArray(runs) || !Number.isSafeInteger(runs[0]?.databaseId) || runs[0].databaseId <= 0) {
    throw new Error("No successful content build to download");
  }
  const artifacts = JSON.parse(await github(["api", "--hostname", "github.com",
    `repos/${repo}/actions/runs/${runs[0].databaseId}/artifacts`], environment));
  return selectProductionArtifact(runs, artifacts);
}

async function getStateFile(directory, name) {
  const target = path.join(directory, name);
  try {
    if (!(await lstat(target)).isFile()) throw new Error(`Unrecognized state file: ${name}`);
    return JSON.parse(await readFile(target, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function trustedDirectory(directory, name) {
  if (!packageRef.test(name)) throw new Error("Invalid private package reference");
  const target = path.join(directory, name);
  if (await realpath(target) !== target || !(await lstat(target)).isDirectory()) throw new Error("Invalid private package directory");
  return target;
}

async function saveCurrent(directory, state, suffix) {
  const temporary = path.join(directory, suffix + ".state");
  await writeFile(temporary, JSON.stringify(state), { flag: "wx" });
  await rename(temporary, path.join(directory, "current.json"));
}

export async function autopublishProduction(options, {
  environment = process.env,
  locate = findArtifact,
  download = async (artifact, directory, env) => github(["run", "download", String(artifact.runId),
    "--repo", repo, "--name", artifact.name, "--dir", directory], env),
  inspect = verifyProductionPackage,
  verifyCandidate = verifyProductionCmsPackage,
  inspectRecovery = inspectBackup,
  verifyCurrent = async (directory) => {
    await verifyCutoverLive();
    await verifyRemoteSamples(directory, { redirect: "error", switched: true });
  },
  refresh = refreshProduction,
} = {}) {
  const directory = await realpath(options.state);
  const relative = path.relative(await realpath(root), directory);
  if (!(relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))) {
    throw new Error("Autopublish state must live outside the repository");
  }
  if (options.apply && (options.confirm !== site || !options.backup)) throw new Error("Missing production publishing authorization");
  if (options.apply && environment.SNB_FTPS_HOST && environment.SNB_FTPS_HOST !== "w01e41a4.kasserver.com") {
    throw new Error("Unrecognized production FTPS host");
  }
  if (options.apply && (!environment.SNB_FTPS_USER?.trim() || !environment.SNB_FTPS_PASSWORD?.trim())) {
    throw new Error("Site-scoped FTPS credentials are required for writes");
  }
  const lock = path.join(directory, "worker.lock");
  try { await mkdir(lock); } catch (error) {
    if (error.code === "EEXIST") throw new Error("An autopublish worker already holds the private lock; do not clear it while any refresh is running");
    throw error;
  }
  try {
    if (await getStateFile(directory, "pending.json")) throw new Error("An interrupted update needs read-only reconciliation before another apply");
    const baseline = await getStateFile(directory, "current.json") ?? { package: "base", id: 0 };
    if (!packageRef.test(baseline.package) || !Number.isSafeInteger(baseline.id) || baseline.id < 0) {
      throw new Error("Invalid last-published state");
    }
    const previous = await trustedDirectory(directory, baseline.package);
    const previousProof = await inspect(previous);
    assertProductionCmsContent(previousProof.content);
    await verifyCurrent(previous);

    const artifact = await locate(environment);
    if (artifact.id === baseline.id) return { status: "current", runId: artifact.runId };
    const next = await mkdtemp(path.join(directory, "package-"));
    await download(artifact, next, environment);
    await verifyCandidate(next, { expectedCommit: artifact.commit });
    const nextProof = await inspect(next);
    const keys = Object.keys(previousProof.publication.collections);
    if (keys.every((key) => previousProof.publication.collections[key] === nextProof.publication.collections[key])) {
      if (options.apply) await saveCurrent(directory, { ...baseline, id: artifact.id }, path.basename(next));
      return { status: "unchanged", runId: artifact.runId };
    }
    if (!options.apply) {
      await refresh({ previous, next, remoteRoot: "/" });
      return { status: "planned", runId: artifact.runId };
    }

    const future = { package: path.basename(next), id: artifact.id };
    const backup = path.resolve(options.backup);
    const recovery = await inspectRecovery(backup, { requireRestore: true });
    if (!recovery.fresh || !recovery.mailDns) throw new Error("Wait for a fresh, restore-tested production backup with its mail DNS baseline");
    const pending = path.join(directory, "pending.json");
    await writeFile(pending, JSON.stringify({ previous: baseline, next: future }), { flag: "wx" });
    // Keep the journal on every error: an interrupted process must not retry
    // a partial change against a guessed baseline.
    await refresh({ previous, next, remoteRoot: "/", mode: "--apply", confirm: site, backup });
    await saveCurrent(directory, future, future.package);
    await unlink(pending);
    return { status: "published", runId: artifact.runId };
  } finally {
    await rmdir(lock);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = await autopublishProduction(parseAutopublishArgs(process.argv.slice(2)));
    console.log(`Autopublish: ${result.status} (GitHub run ${result.runId}).`);
  } catch (error) {
    console.error(`Autopublish stopped: ${error.message}`);
    process.exitCode = 1;
  }
}
