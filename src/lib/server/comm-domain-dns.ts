import { promises as dnsPromises } from "node:dns";
import {
  MAIL_FROM_MX_HOST,
  type AdvisoryHint,
  type AdvisoryRecordResult,
  type DnsAdvisory,
  type DnsRecord,
} from "@/lib/communication-domains/records";

// P2 domain setup (p2-1 task 1.8, owner decision Q6): live ADVISORY DNS checks for the wizard.
// "Found in DNS" is a hint; Amazon SES's own status is authoritative (E7).
//
// Safety: DNS queries only (CNAME, MX, TXT and A), never an HTTP request or any follow-on action.
// Every name queried is derived from the registered, normalized domain and must end with it, so a
// caller can't point the resolver at an arbitrary name or an address. Each lookup has a timeout and
// the whole check has a deadline. The resolver is injectable for tests.
//
// Note on E7: the plan proposed running these lookups in the provisioner. They run in the CRM here
// because "Check now" needs an immediate answer and the lookups are read-only DNS; the provisioner
// stays the only place that talks to AWS.

export type DnsResolverLike = {
  resolveCname(name: string): Promise<string[]>;
  resolveMx(name: string): Promise<Array<{ exchange: string; priority: number }>>;
  resolveTxt(name: string): Promise<string[][]>;
  resolve4(name: string): Promise<string[]>;
};

export const DNS_LOOKUP_TIMEOUT_MS = 2_500;
export const DNS_ADVISORY_DEADLINE_MS = 8_000;

export function createSystemResolver(timeoutMs = DNS_LOOKUP_TIMEOUT_MS): DnsResolverLike {
  const resolver = new dnsPromises.Resolver({ timeout: timeoutMs, tries: 2 });
  return {
    resolveCname: name => resolver.resolveCname(name),
    resolveMx: name => resolver.resolveMx(name),
    resolveTxt: name => resolver.resolveTxt(name),
    resolve4: name => resolver.resolve4(name),
  };
}

type Lookup<T> = { ok: true; value: T } | { ok: false; missing: boolean };

const MISSING_CODES = new Set(["ENOTFOUND", "ENODATA", "NXDOMAIN", "ENONAME"]);
const SAFE_NAME = /^[a-z0-9_]([a-z0-9_-]{0,62})(\.[a-z0-9_]([a-z0-9-]{0,62}))+$/;

function clean(value: string) {
  return value.trim().toLowerCase().replace(/\.$/, "");
}

export function isQueryableName(name: string, domain: string) {
  return name.length <= 253 && SAFE_NAME.test(name) && (name === domain || name.endsWith(`.${domain}`));
}

async function lookup<T>(name: string, domain: string, run: () => Promise<T>, deadline: number, timeoutMs: number): Promise<Lookup<T>> {
  if (!isQueryableName(name, domain)) return { ok: false, missing: false };
  const remaining = Math.min(timeoutMs, deadline - Date.now());
  if (remaining <= 0) return { ok: false, missing: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("DNS timeout"), { code: "ETIMEOUT" })), remaining);
      }),
    ]);
    return { ok: true, value };
  } catch (error) {
    const code = (error as { code?: string })?.code ?? "";
    return { ok: false, missing: MISSING_CODES.has(code) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function parseDmarc(txt: string[][] | null): DnsAdvisory["dmarc"] {
  if (!txt) return { found: false, policy: null, aspf: null, adkim: null };
  const record = txt.map(parts => parts.join("")).find(value => /^v=dmarc1\b/i.test(value.trim()));
  if (!record) return { found: false, policy: null, aspf: null, adkim: null };
  const tags = new Map<string, string>();
  for (const part of record.split(";")) {
    const [key, ...rest] = part.split("=");
    if (key && rest.length) tags.set(key.trim().toLowerCase(), rest.join("=").trim().toLowerCase());
  }
  const allowed = (value: string | undefined, options: string[]) => (value && options.includes(value) ? value : null);
  return { found: true, policy: allowed(tags.get("p"), ["none", "quarantine", "reject"]), aspf: allowed(tags.get("aspf"), ["r", "s"]), adkim: allowed(tags.get("adkim"), ["r", "s"]) };
}

/**
 * Looks up each proposed record once (plus up to two diagnostic lookups for a missing DKIM name and
 * the DMARC record, read only). Never throws for DNS errors: an unreachable resolver is reported as
 * LOOKUP_FAILED with the DNS_LOOKUP_FAILED hint.
 */
export async function runDnsAdvisory(input: {
  domain: string;
  records: readonly DnsRecord[];
  resolver: DnsResolverLike;
  now?: Date;
  deadlineMs?: number;
  timeoutMs?: number;
}): Promise<DnsAdvisory> {
  const { domain, resolver } = input;
  const deadline = Date.now() + (input.deadlineMs ?? DNS_ADVISORY_DEADLINE_MS);
  const timeoutMs = input.timeoutMs ?? DNS_LOOKUP_TIMEOUT_MS;
  const hints = new Set<AdvisoryHint>();
  const results: AdvisoryRecordResult[] = [];
  let lookupFailed = false;

  const checkRecord = async (record: DnsRecord): Promise<AdvisoryRecordResult> => {
    if (record.type === "CNAME") {
      const found = await lookup(record.name, domain, () => resolver.resolveCname(record.name), deadline, timeoutMs);
      if (found.ok) {
        const seen = found.value.map(clean);
        return { key: record.key, status: seen.includes(clean(record.value)) ? "FOUND" : "DIFFERENT", seen: seen.slice(0, 3) };
      }
      if (!found.missing) {
        lookupFailed = true;
        return { key: record.key, status: "LOOKUP_FAILED" };
      }
      const doubled = `${record.name}.${domain}`;
      const [twice, address] = await Promise.all([
        lookup(doubled, domain, () => resolver.resolveCname(doubled), deadline, timeoutMs),
        lookup(record.name, domain, () => resolver.resolve4(record.name), deadline, timeoutMs),
      ]);
      if (twice.ok && twice.value.length) hints.add("DKIM_DOUBLED_SUFFIX");
      if (address.ok && address.value.length) hints.add("DKIM_FLATTENED_OR_PROXIED");
      return { key: record.key, status: "NOT_FOUND" };
    }
    if (record.type === "MX") {
      const found = await lookup(record.name, domain, () => resolver.resolveMx(record.name), deadline, timeoutMs);
      if (!found.ok) {
        if (!found.missing) lookupFailed = true;
        return { key: record.key, status: found.missing ? "NOT_FOUND" : "LOOKUP_FAILED" };
      }
      const seen = found.value.map(mx => clean(mx.exchange));
      if (seen.includes(MAIL_FROM_MX_HOST)) {
        if (seen.some(host => host !== MAIL_FROM_MX_HOST)) hints.add("MAIL_FROM_MX_CONFLICT");
        return { key: record.key, status: "FOUND", seen: seen.slice(0, 3) };
      }
      if (seen.length) hints.add("MAIL_FROM_MX_CONFLICT");
      return { key: record.key, status: seen.length ? "DIFFERENT" : "NOT_FOUND", seen: seen.slice(0, 3) };
    }
    const found = await lookup(record.name, domain, () => resolver.resolveTxt(record.name), deadline, timeoutMs);
    if (!found.ok) {
      if (!found.missing) lookupFailed = true;
      return { key: record.key, status: found.missing ? "NOT_FOUND" : "LOOKUP_FAILED" };
    }
    const spf = found.value.map(parts => parts.join("").trim()).filter(value => /^v=spf1(\s|$)/i.test(value));
    if (spf.length > 1) {
      hints.add("MAIL_FROM_SECOND_SPF");
      return { key: record.key, status: "DIFFERENT", seen: spf.slice(0, 3) };
    }
    if (spf.length === 1) {
      if (/\binclude:amazonses\.com\b/i.test(spf[0])) return { key: record.key, status: "FOUND", seen: spf };
      hints.add("MAIL_FROM_SPF_CONFLICT");
      return { key: record.key, status: "DIFFERENT", seen: spf };
    }
    return { key: record.key, status: "NOT_FOUND" };
  };

  for (const record of input.records) results.push(await checkRecord(record));
  const dmarcName = `_dmarc.${domain}`;
  const dmarcLookup = await lookup(dmarcName, domain, () => resolver.resolveTxt(dmarcName), deadline, timeoutMs);
  const dmarc = dmarcLookup.ok ? parseDmarc(dmarcLookup.value) : dmarcLookup.missing ? parseDmarc(null) : null;
  if (lookupFailed) hints.add("DNS_LOOKUP_FAILED");
  return { checkedAt: (input.now ?? new Date()).toISOString(), records: results, hints: [...hints], dmarc };
}
