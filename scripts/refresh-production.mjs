import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyProductionCms } from "./cms-publication.mjs";
import { assertProductionMailDnsUnchanged } from "./production-mail-dns.mjs";
import {
  planProductionArchive,
  checkRetiredPaths,
} from "./production-archive.mjs";
import {
  assertProductionCmsContent,
  verifyClosedProductionRegistrations,
  verifyProductionRegistrations,
} from "./production-content.mjs";
import { verifyRemoteSamples } from "./stage-production.mjs";
import { verifyCutoverLive } from "./switch-production.mjs";
import {
  inspectBackup,
  verifyProductionPackage,
} from "./verify-production-cutover.mjs";

const directory = path.dirname(fileURLToPath(import.meta.url));
const domain = "sonnenblume-mg.com";
const origin = `https://${domain}`;
const direct = { redirect: "error", switched: true };
const python =
  process.env.PYTHON?.trim() ||
  (process.platform === "win32" ? "python" : "python3");

export function parseRefreshArguments(args) {
  const options = { remoteRoot: "/" };
  const modes = ["--apply", "--recover", "--verify-published"];
  const values = {
    "--previous": "previous",
    "--next": "next",
    "--backup": "backup",
    "--confirm": "confirm",
    "--remote-root": "remoteRoot",
  };
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (modes.includes(argument)) {
      if (options.mode) throw new Error("Select one refresh mode");
      options.mode = argument;
    } else if (Object.hasOwn(values, argument)) {
      const value = args[++index];
      if (!value || value.startsWith("--"))
        throw new Error(`Missing value for ${argument}`);
      options[values[argument]] = ["--confirm", "--remote-root"].includes(
        argument,
      )
        ? value
        : path.resolve(value);
    } else throw new Error(`Unknown option: ${argument}`);
  }
  if (!options.previous || !options.next)
    throw new Error("Both --previous and --next packages are required");
  if (!["/", `/${domain}`].includes(options.remoteRoot))
    throw new Error("Invalid production webroot");
  if (
    ["--apply", "--recover"].includes(options.mode) &&
    options.confirm !== domain
  ) {
    throw new Error(`Production writes require --confirm ${domain}`);
  }
  if (options.mode === "--apply" && !options.backup)
    throw new Error("Applying requires a fresh --backup");
  return options;
}

function run(command, args, { confirm = false, mailDns = null } = {}) {
  const env = { ...process.env };
  delete env.SNB_PRODUCTION_DEPLOY_CONFIRM;
  delete env.SNB_PRODUCTION_MAIL_DNS_BASELINE;
  if (confirm) env.SNB_PRODUCTION_DEPLOY_CONFIRM = domain;
  if (mailDns) env.SNB_PRODUCTION_MAIL_DNS_BASELINE = JSON.stringify(mailDns);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: "inherit",
      env,
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("exit", (code, signal) =>
      code === 0
        ? resolve()
        : reject(
            new Error(
              `Local verification or refresh process stopped (${code ?? signal})`,
            ),
          ),
    );
  });
}

export async function refreshProduction(options) {
  const archive = await planProductionArchive(options.previous, options.next);
  const remote = options.mode !== undefined;
  if (remote && !archive.editorial)
    throw new Error("Production requires two verified editorial packages");
  const target = await verifyProductionPackage(options.next);
  if (remote) {
    assertProductionCmsContent(target.content);
    assertProductionCmsContent((await verifyProductionPackage(options.previous)).content);
  }
  const verifyRegistrations = async () => {
    const previous = await verifyProductionPackage(options.previous);
    await verifyProductionRegistrations(target.content, origin);
    await verifyClosedProductionRegistrations(
      previous.content,
      target.content,
      origin,
    );
  };
  if (options.mode === "--verify-published") {
    await verifyCutoverLive();
    await verifyRemoteSamples(options.next, direct);
    await verifyProductionCms(target.publication, origin);
    await verifyRegistrations();
    const baseline = process.env.SNB_PRODUCTION_MAIL_DNS_BASELINE;
    if (baseline || process.env.SNB_PRODUCTION_DEPLOY_CONFIRM === domain) {
      await assertProductionMailDnsUnchanged(baseline ? JSON.parse(baseline) : null);
    }
    const remaining = (await checkRetiredPaths(archive.retiredPaths)).filter(
      ({ missing }) => !missing,
    );
    if (remaining.length) {
      const examples = remaining
        .slice(0, 5)
        .map(
          ({ pathname, status, error }) => `${pathname} (${status ?? error})`,
        );
      throw new Error(
        `${remaining.length} retired URL(s) still accessible or unverified: ${examples.join(", ")}`,
      );
    }
    console.log(
      `Checked public pages, WordPress and ${archive.retiredPaths.length} archived paths`,
    );
    return;
  }
  const writes = ["--apply", "--recover"].includes(options.mode);
  if (writes) {
    if (options.confirm !== domain)
      throw new Error(`Production writes require --confirm ${domain}`);
    for (const name of ["SNB_FTPS_USER", "SNB_FTPS_PASSWORD"]) {
      if (!process.env[name]?.trim()) throw new Error(`${name} is required`);
    }
  }
  let mailDns = null;
  if (options.mode === "--apply") {
    if (!target.fresh)
      throw new Error("Production refresh package is older than 24 hours");
    const backup = await inspectBackup(options.backup, { requireRestore: true });
    if (!backup.fresh)
      throw new Error("Production backup is older than 24 hours");
    mailDns = backup.mailDns;
    if (!mailDns) throw new Error("The backup has no verified authoritative mail DNS baseline");
    await run(python, [
      path.join(directory, "upload-wordpress-ftps.py"),
      "--source",
      path.join(options.backup, "wordpress-files"),
      "--manifest",
      path.join(options.backup, "wordpress-files-manifest.json"),
      "--verify-only",
    ]);
    await verifyCutoverLive();
    await verifyRemoteSamples(options.previous, direct);
    await verifyProductionCms(target.publication, origin);
    await verifyRegistrations();
    await assertProductionMailDnsUnchanged(mailDns);
  }
  const args = [
    path.join(directory, "refresh-production-ftps.py"),
    "--previous",
    options.previous,
    "--next",
    options.next,
    "--remote-root",
    options.remoteRoot,
    "--node",
    process.execPath,
  ];
  if (writes) args.push(options.mode);
  await run(python, args, { confirm: writes, mailDns });
  if (!remote) console.log("Dry run only. No network writes.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await refreshProduction(parseRefreshArguments(process.argv.slice(2)));
  } catch (error) {
    console.error(`Production refresh stopped: ${error.message}`);
    process.exitCode = 1;
  }
}
