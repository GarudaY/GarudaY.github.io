import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyRemoteSamples } from "./stage-production.mjs";
import { verifyProductionPackage } from "./verify-production-cutover.mjs";

const siteUrl = "https://sonnenblume-mg.com";
const detailPath =
  /^(?:de|uk)\/(?:courses|events|people)\/[a-z0-9]+(?:-[a-z0-9]+)*\/(?:[a-z0-9_.$-]+\/)*[a-z0-9_.$-]+\.(?:html|txt|rsc)$/i;
const cmsImagePath = /^cms-media\/[a-f0-9]{64}\.webp$/;

function isManagedFile(relative) {
  return detailPath.test(relative) || cmsImagePath.test(relative);
}

function publicPath(relative) {
  return `/${relative.split("/").map(encodeURIComponent).join("/")}`;
}

export async function planProductionArchive(
  previousDirectory,
  nextDirectory,
  { now = Date.now() } = {},
) {
  if (path.resolve(previousDirectory) === path.resolve(nextDirectory)) {
    throw new Error("Archive audit requires two distinct packages.");
  }
  const [previous, next] = await Promise.all(
    [previousDirectory, nextDirectory].map((directory) =>
      verifyProductionPackage(directory, { includeEntries: true, now }),
    ),
  );
  if (Date.parse(next.generatedAt) <= Date.parse(previous.generatedAt)) {
    throw new Error(
      "The target export must be newer than the last live export.",
    );
  }
  const nextPaths = new Set(next.entries.map(({ path }) => path));
  const retiredFiles = [];
  const retiredPaths = new Set();
  let retainedFiles = 0;
  for (const entry of previous.entries) {
    const relative = entry.path;
    if (nextPaths.has(relative)) continue;
    if (!isManagedFile(relative)) {
      retainedFiles++;
      continue;
    }
    retiredFiles.push(entry);
    const pathname = publicPath(relative);
    retiredPaths.add(pathname);
    if (pathname.endsWith("/index.html"))
      retiredPaths.add(pathname.slice(0, -"index.html".length));
  }
  return {
    previous: previous.generatedAt,
    next: next.generatedAt,
    editorial:
      previous.content?.source === "editorial" &&
      next.content?.source === "editorial",
    retiredFiles,
    retiredPaths: [...retiredPaths].sort(),
    retainedFiles,
  };
}

export async function checkRetiredPaths(paths, { fetchImpl = fetch } = {}) {
  const results = [];
  for (let offset = 0; offset < paths.length; offset += 4) {
    const batch = await Promise.all(
      paths.slice(offset, offset + 4).map(async (pathname) => {
        const url = new URL(pathname, siteUrl);
        if (
          url.origin !== siteUrl ||
          url.pathname !== pathname ||
          url.search ||
          url.hash
        ) {
          throw new Error("Archive audit received an invalid production path.");
        }
        const relative = decodeURIComponent(pathname.slice(1));
        if (
          !isManagedFile(
            relative.endsWith("/") ? `${relative}index.html` : relative,
          )
        ) {
          throw new Error("Archive audit is limited to managed content files.");
        }
        try {
          const response = await fetchImpl(url, {
            cache: "no-store",
            redirect: "manual",
            signal: AbortSignal.timeout(10_000),
          });
          await response.body?.cancel();
          return {
            pathname,
            status: response.status,
            missing: [404, 410].includes(response.status),
          };
        } catch (error) {
          return { pathname, error: error.message, missing: false };
        }
      }),
    );
    results.push(...batch);
  }
  return results;
}

function parseArguments(args) {
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === "--live") options.live = true;
    else if (["--previous", "--next", "--output"].includes(argument)) {
      const value = args[++index];
      if (!value || value.startsWith("--"))
        throw new Error(`Missing value for ${argument}`);
      options[argument.slice(2)] = path.resolve(value);
    } else throw new Error(`Unknown option: ${argument}`);
  }
  if (!options.previous || !options.next) {
    throw new Error(
      "Usage: --previous <last-live-package> --next <target-package> [--output <private-report.json>] [--live]",
    );
  }
  return options;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { previous, next, live, output } = parseArguments(
      process.argv.slice(2),
    );
    const report = await planProductionArchive(previous, next);
    if (live) {
      if (!report.editorial)
        throw new Error(
          "Live audit requires two verified editorial production packages.",
        );
      await verifyRemoteSamples(next, { switched: true });
      report.live = await checkRetiredPaths(report.retiredPaths);
    }
    if (output)
      await writeFile(output, `${JSON.stringify(report, null, 2)}\n`, {
        encoding: "utf8",
        flag: "wx",
      });
    const failed = report.live?.filter(({ missing }) => !missing) ?? [];
    console.log(
      `Archive audit: ${report.retiredFiles.length} managed files, ${report.retiredPaths.length} URLs, ${report.retainedFiles} other superseded files left alone.`,
    );
    if (live) {
      for (const failure of failed)
        console.error(
          `${failure.pathname}: ${failure.status ?? failure.error}`,
        );
      console.log(
        `HTTP archive check: ${report.live.length - failed.length} unreachable (404/410), ${failed.length} still accessible or unverified.`,
      );
      if (failed.length) process.exitCode = 1;
    }
  } catch (error) {
    console.error(`Archive audit failed: ${error.message}`);
    process.exitCode = 1;
  }
}
