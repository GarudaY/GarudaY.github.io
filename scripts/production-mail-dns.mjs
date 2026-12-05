import { Resolver, resolve4, resolveNs } from "node:dns/promises";
import { writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { fileURLToPath } from "node:url";

export const productionMailDomain = "sonnenblume-mg.com";
export const productionMailDnsFile = "production-mail-dns.json";
const fields = ["authorities", "mx", "spf", "dmarc"];
const validHost = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function hostname(value) {
  const normal = typeof value === "string" ? value.toLowerCase().replace(/\.$/, "") : "";
  if (!validHost.test(normal)) throw new Error("Invalid DNS hostname in production mail records");
  return normal;
}

function authoritiesOf(names) {
  const authorities = [...new Set(names.map(hostname))].sort();
  if (authorities.length < 2 || authorities.length > 8) {
    throw new Error("Expected between two and eight authoritative DNS servers for production");
  }
  return authorities;
}

function mxOf(records) {
  if (!Array.isArray(records) || !records.length) throw new Error("Missing production MX records");
  return records.map(({ exchange, priority }) => {
    if (!Number.isInteger(priority) || priority < 0 || priority > 65535) {
      throw new Error("Invalid production MX priority");
    }
    return { exchange: hostname(exchange), priority };
  }).sort((a, b) => a.priority - b.priority || a.exchange.localeCompare(b.exchange));
}

function onePolicy(records, prefix, label) {
  const matches = records.map((parts) => parts.join("")).filter((text) => prefix.test(text));
  if (matches.length !== 1) throw new Error("Expected exactly one production " + label + " record");
  return matches[0];
}

const spfPrefix = /^v=spf1(?:[ \t]|$)/i;
const dmarcPrefix = /^v=DMARC1(?:\s*;|$)/i;

export function validateProductionMailDns(snapshot) {
  if (snapshot?.schema !== 1 || snapshot.domain !== productionMailDomain ||
      typeof snapshot.capturedAt !== "string" || !Number.isFinite(Date.parse(snapshot.capturedAt)) ||
      !Array.isArray(snapshot.authorities) ||
      typeof snapshot.spf !== "string" || !spfPrefix.test(snapshot.spf) ||
      typeof snapshot.dmarc !== "string" || !dmarcPrefix.test(snapshot.dmarc)) {
    throw new Error("Invalid production mail DNS snapshot");
  }
  return {
    schema: 1,
    domain: productionMailDomain,
    capturedAt: snapshot.capturedAt,
    authorities: authoritiesOf(snapshot.authorities),
    mx: mxOf(snapshot.mx),
    spf: snapshot.spf,
    dmarc: snapshot.dmarc,
  };
}

function differences(expected, observed, names = fields) {
  return names.filter((name) => JSON.stringify(expected[name]) !== JSON.stringify(observed[name]));
}

export function verifyMailDnsContinuity(expected, observed) {
  const changed = differences(validateProductionMailDns(expected), validateProductionMailDns(observed));
  if (changed.length) {
    throw new Error("Production DNS differs from the backup: " + changed.join(", ") + ". Do not switch the frontend.");
  }
}

export async function assertProductionMailDnsUnchanged(expected) {
  if (!expected) throw new Error("Missing verified mail DNS baseline");
  verifyMailDnsContinuity(expected, await readProductionMailDns());
}

function resolverFor(address) {
  const resolver = new Resolver({ timeout: 3500, tries: 2 });
  resolver.setServers([address]);
  return resolver;
}

export async function readProductionMailDns({
  findAuthorities = resolveNs,
  findAddresses = resolve4,
  createResolver = resolverFor,
  now = new Date(),
} = {}) {
  const domain = productionMailDomain;
  const authorities = authoritiesOf(await findAuthorities(domain));
  const answers = await Promise.all(authorities.map(async (name) => {
    // Query the authoritative servers directly instead of trusting a cached recursive answer.
    const addresses = await findAddresses(name);
    const address = addresses.find((value) => isIP(value) === 4);
    if (!address) throw new Error("Missing IPv4 address for an authoritative production DNS server");
    const resolver = createResolver(address);
    const [mx, rootTxt, dmarcTxt] = await Promise.all([
      resolver.resolveMx(domain),
      resolver.resolveTxt(domain),
      resolver.resolveTxt("_dmarc." + domain),
    ]);
    return {
      mx: mxOf(mx),
      spf: onePolicy(rootTxt, spfPrefix, "SPF"),
      dmarc: onePolicy(dmarcTxt, dmarcPrefix, "DMARC"),
    };
  }));
  if (answers.some((entry) => differences(answers[0], entry, ["mx", "spf", "dmarc"]).length)) {
    throw new Error("Authoritative production DNS servers disagree on mail records");
  }
  return validateProductionMailDns({
    schema: 1, domain, capturedAt: now.toISOString(), authorities, ...answers[0],
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4 || process.argv[2] !== "--output") {
      throw new Error("Use --output <new snapshot path>; no DNS records will be changed.");
    }
    const snapshot = await readProductionMailDns();
    await writeFile(process.argv[3], JSON.stringify(snapshot, null, 2) + "\n", { flag: "wx" });
    console.log("Verified " + snapshot.authorities.length + " authoritative servers; captured MX, SPF and DMARC.");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
