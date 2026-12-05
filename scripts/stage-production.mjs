import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cmsPublicationFile } from "./cms-publication.mjs";
import { verifyLiveLegacySitemap } from "./legacy-redirects.mjs";
import { assertProductionMailDnsUnchanged } from "./production-mail-dns.mjs";
import { cutoverRootFiles, cutoverRootPath } from "./production-legacy-paths.mjs";
import {
  assertLegacyHomepageStillActive,
  findLatestBackup,
  runPreflight,
} from "./verify-production-cutover.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const productionDomain = "sonnenblume-mg.com";
const productionOrigin = `https://${productionDomain}`;
const remoteSamplePaths = [
  "de/index.html",
  "uk/index.html",
  ...cutoverRootFiles.map(cutoverRootPath),
  "images/donation/bank-transfer-epc-qr.png",
];

function run(command, args, environment = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      env: environment,
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `${command} exited with ${code ?? `signal ${signal ?? "unknown"}`}`,
          ),
        );
    });
  });
}

export function parseStageArguments(args) {
  const options = {
    apply: false,
    packageDirectory: path.join(root, ".production-upload"),
    documentsDirectory: path.dirname(root),
  };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--apply") options.apply = true;
    else if (argument === "--package")
      options.packageDirectory = path.resolve(args[++index]);
    else if (argument === "--backup")
      options.backupDirectory = path.resolve(args[++index]);
    else if (argument === "--confirm") options.confirm = args[++index];
    else if (argument === "--host") options.host = args[++index];
    else if (argument === "--remote-root") options.remoteRoot = args[++index];
    else throw new Error(`Unknown option: ${argument}`);
  }
  if (options.apply && options.confirm !== productionDomain) {
    throw new Error(
      `Production staging requires --confirm ${productionDomain}`,
    );
  }
  return options;
}

export async function verifyRemoteSamples(
  packageDirectory,
  { fetchImpl = fetch, siteUrl = productionOrigin, redirect = "follow", switched = false } = {},
) {
  const manifest = JSON.parse(
    await readFile(
      path.join(packageDirectory, "production-upload-manifest.json"),
      "utf8",
    ),
  );
  const byPath = new Map(
    manifest.webroot?.entries?.map((entry) => [entry.path, entry]) || [],
  );
  const verified = [];
  const samples = byPath.has(cmsPublicationFile)
    ? [...remoteSamplePaths, cmsPublicationFile]
    : remoteSamplePaths;
  for (const relative of samples) {
    const entry = byPath.get(relative);
    if (!entry)
      throw new Error(`Remote sample is missing from manifest: ${relative}`);
    const pathname =
      relative === "de/index.html"
        ? "/de/"
        : relative === "uk/index.html"
          ? "/uk/"
          : switched && cutoverRootFiles.some((name) => cutoverRootPath(name) === relative)
            ? `/${path.posix.basename(relative)}`
            : `/${relative}`;
    const response = await fetchImpl(new URL(pathname, siteUrl), {
      cache: "no-store",
      redirect,
      signal: AbortSignal.timeout(20_000),
      headers: { "User-Agent": "Sonnenblume staged-file verification/1.0" },
    });
    if (response.status !== 200) {
      throw new Error(
        `Remote sample ${pathname} returned HTTP ${response.status}`,
      );
    }
    const content = Buffer.from(await response.arrayBuffer());
    const digest = createHash("sha256").update(content).digest("hex");
    if (content.length !== entry.bytes || digest !== entry.sha256) {
      throw new Error(`Remote sample checksum mismatch: ${pathname}`);
    }
    verified.push(pathname);
  }
  return verified;
}

export function assertInitialProductionStage(report) {
  const home = report.checks.find(({ check }) => check === "live-root");
  if (!home?.oldWordPress || home.status !== 200) {
    throw new Error("Initial staging is permitted only while the old WordPress home page is live. Updating a live static site requires archive reconciliation.");
  }
}

export async function stageProduction(options) {
  const backupDirectory =
    options.backupDirectory ||
    (await findLatestBackup(options.documentsDirectory));
  if (!backupDirectory) throw new Error("No production backup was found");

  const report = await runPreflight({
    packageDirectory: options.packageDirectory,
    backupDirectory,
    live: true,
  });
  for (const check of report.checks) {
    console.log(
      `${check.level.toUpperCase().padEnd(5)} ${check.check}: ${check.message}`,
    );
  }
  if (!report.summary.ready) {
    throw new Error(
      `Production staging blocked by ${report.summary.block} preflight check(s)`,
    );
  }
  if (options.apply) assertInitialProductionStage(report);
  const mailDns = report.checks.find(({ check }) => check === "fresh-backup")?.mailDns;

  const python =
    process.env.PYTHON?.trim() ||
    (process.platform === "win32" ? "python" : "python3");
  const backupManifest = path.join(
    backupDirectory,
    "wordpress-files-manifest.json",
  );
  await run(python, [
    path.join(root, "scripts", "upload-wordpress-ftps.py"),
    "--source",
    path.join(backupDirectory, "wordpress-files"),
    "--manifest",
    backupManifest,
    "--verify-only",
  ]);

  const uploaderArguments = [
    path.join(root, "scripts", "stage-production-ftps.py"),
    "--package",
    options.packageDirectory,
    options.apply ? "--apply" : "--verify-only",
  ];
  if (options.host) uploaderArguments.push("--host", options.host);
  if (options.remoteRoot)
    uploaderArguments.push("--remote-root", options.remoteRoot);

  if (options.apply) {
    for (const name of ["SNB_FTPS_USER", "SNB_FTPS_PASSWORD"]) {
      if (!process.env[name]?.trim()) {
        throw new Error(`${name} is required for production staging`);
      }
    }
    await assertProductionMailDnsUnchanged(mailDns);
    await verifyLiveLegacySitemap({ siteUrl: productionOrigin });
  }
  await run(
    python,
    uploaderArguments,
    options.apply
      ? { ...process.env, SNB_PRODUCTION_DEPLOY_CONFIRM: productionDomain }
      : process.env,
  );
  if (options.apply) {
    const samples = await verifyRemoteSamples(options.packageDirectory);
    await assertLegacyHomepageStillActive(productionOrigin);
    await assertProductionMailDnsUnchanged(mailDns);
    console.log(`Verified staged production samples: ${samples.join(", ")}`);
  }
  return { report, backupDirectory, applied: options.apply };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const outcome = await stageProduction(
      parseStageArguments(process.argv.slice(2)),
    );
    if (!outcome.applied) {
      console.log(
        `Dry run passed using ${outcome.backupDirectory}. No network writes were made.`,
      );
    }
  } catch (error) {
    console.error(`Production staging failed: ${error.message}`);
    process.exitCode = 1;
  }
}
