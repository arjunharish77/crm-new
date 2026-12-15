import { promises as dnsPromises } from "node:dns";

// DKIM verification restart (owner approval 14 Dec 2026, G-W6): the advisory DNS check a SCHEDULED
// restart needs (claim dkimRestart = IF_DKIM_RECORDS_FOUND). A scheduled check restarts SES's DKIM
// verification only when every DKIM CNAME `<token>._domainkey.<domain>` now resolves to the value SES
// itself returned (`<token>.<SigningHostedZone>`). A Tenant Admin's "Check again" does not need it.
//
// Why here and not in the CRM: the CRM's advisory lookups (src/lib/server/comm-domain-dns.ts) answer
// "Check now" at once, but a scheduled check has no request to answer, and the provisioner's signed
// call to the CRM has a 2.5 s budget, too short for DNS inside the CRM's report. This module is
// therefore the E7 lookup the p2-1 plan first placed in the provisioner, narrowed to the DKIM CNAMEs.
//
// Safety: CNAME queries only, never an HTTP request. Every name is built from SES's own tokens and
// the claimed domain and must end with that domain; each lookup has a timeout and all run in
// parallel. A DNS error never throws: it is LOOKUP_FAILED, and no restart happens.

export type CnameResolver = { resolveCname(name: string): Promise<string[]> };
export type DkimDnsResult = "FOUND" | "NOT_FOUND" | "LOOKUP_FAILED";

export const DKIM_DNS_TIMEOUT_MS = 2_500;
const MISSING = new Set(["ENOTFOUND", "ENODATA", "NXDOMAIN", "ENONAME"]);
const TOKEN = /^[a-z0-9]{16,64}$/;
const ZONE = /^[a-z0-9]([a-z0-9-]{0,62})(\.[a-z0-9]([a-z0-9-]{0,62}))+$/;
const DOMAIN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function createSystemCnameResolver(timeoutMs = DKIM_DNS_TIMEOUT_MS): CnameResolver {
  const resolver = new dnsPromises.Resolver({ timeout: timeoutMs, tries: 2 });
  return { resolveCname: name => resolver.resolveCname(name) };
}

const clean = (value: string) => value.trim().toLowerCase().replace(/\.$/, "");

async function lookup(resolver: CnameResolver, name: string, timeoutMs: number): Promise<{ ok: true; values: string[] } | { ok: false; missing: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const values = await Promise.race([
      resolver.resolveCname(name),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("DNS timeout"), { code: "ETIMEOUT" })), timeoutMs);
      }),
    ]);
    return { ok: true, values: values.map(clean) };
  } catch (error) {
    return { ok: false, missing: MISSING.has((error as { code?: string })?.code ?? "") };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * FOUND only when SES gave at least one token and EVERY `<token>._domainkey.<domain>` resolves to
 * `<token>.<signingHostedZone>`. NOT_FOUND when one is missing or points elsewhere; LOOKUP_FAILED when
 * a lookup failed, the input is unusable, or a name would fall outside the domain.
 */
export async function checkDkimRecords(input: {
  domain: string;
  tokens: readonly string[];
  signingHostedZone: string | null;
  resolver: CnameResolver;
  timeoutMs?: number;
}): Promise<DkimDnsResult> {
  const domain = clean(input.domain);
  const zone = clean(input.signingHostedZone || "dkim.amazonses.com");
  if (!DOMAIN.test(domain) || domain.length > 253 || !ZONE.test(zone)) return "LOOKUP_FAILED";
  const tokens = input.tokens.slice(0, 5);
  if (!tokens.length || tokens.some(token => !TOKEN.test(token))) return "LOOKUP_FAILED";
  const timeoutMs = input.timeoutMs ?? DKIM_DNS_TIMEOUT_MS;
  const results = await Promise.all(tokens.map(async token => {
    const name = `${token}._domainkey.${domain}`;
    if (name.length > 253 || !name.endsWith(`.${domain}`)) return "LOOKUP_FAILED" as const;
    const found = await lookup(input.resolver, name, timeoutMs);
    if (!found.ok) return found.missing ? ("NOT_FOUND" as const) : ("LOOKUP_FAILED" as const);
    return found.values.includes(`${token}.${zone}`) ? ("FOUND" as const) : ("NOT_FOUND" as const);
  }));
  if (results.includes("LOOKUP_FAILED")) return "LOOKUP_FAILED";
  return results.every(result => result === "FOUND") ? "FOUND" : "NOT_FOUND";
}
