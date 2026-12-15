import { domainToASCII, domainToUnicode } from "node:url";
import { parse as parseDomain } from "tldts";
import { isPlatformDomain } from "@comm/contracts/provisioning";

// P2 domain setup (p2-1 task 1.1): one normalization for every place a client domain enters the
// CRM, so two workspaces can never claim the same name in two spellings. Pure; no I/O.
//
// Public suffixes (E8; owner decision 2026-12-13): the full Public Suffix List through the pinned
// `tldts` package, ICANN and private (shared hosting) sections both, so a name that IS a suffix
// (co.in, github.io, myshopify.com, s3.amazonaws.com ...) is refused. A registrable name under a
// suffix (acme.co.in, team.github.io) is allowed: SES verification still needs DNS control. The
// built-in list below is kept as an extra guard in case the packaged list ever misses one.

export type DomainNormalizationError =
  | "DOMAIN_INVALID"
  | "DOMAIN_PUBLIC_SUFFIX"
  | "DOMAIN_PLATFORM_RESERVED"
  | "DOMAIN_RESERVED";

export type NormalizedDomain = { domain: string; displayDomain: string };

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export const PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  // generic and sponsored
  "com", "net", "org", "info", "biz", "edu", "gov", "mil", "int", "io", "co", "ai", "app", "dev", "me", "in", "us", "uk",
  "online", "site", "store", "tech", "xyz", "cloud", "email", "page", "website", "space", "live", "pro", "mobi", "name",
  // India
  "co.in", "net.in", "org.in", "gen.in", "firm.in", "ind.in", "ac.in", "edu.in", "res.in", "gov.in", "nic.in", "mil.in",
  "bharat.in", "er.in", "internet.in", "uk.in", "us.in",
  // common country second levels
  "co.uk", "org.uk", "me.uk", "ltd.uk", "plc.uk", "net.uk", "ac.uk", "gov.uk", "nhs.uk", "sch.uk",
  "com.au", "net.au", "org.au", "edu.au", "gov.au", "id.au", "co.nz", "org.nz", "net.nz", "co.za", "org.za",
  "com.sg", "edu.sg", "gov.sg", "com.my", "co.jp", "ne.jp", "or.jp", "com.br", "com.cn", "com.hk", "com.tw", "co.kr",
  "com.mx", "com.ar", "com.tr", "co.id", "com.ph", "com.pk", "com.bd", "com.np", "com.lk", "lk", "ae", "co.ae", "sa", "com.sa",
  "qa", "com.qa", "com.eg", "co.ke", "com.ng", "de", "fr", "es", "it", "nl", "eu", "ca", "ch", "se", "no", "jp", "cn", "sg",
  // shared hosting / platform suffixes
  "github.io", "gitlab.io", "herokuapp.com", "vercel.app", "netlify.app", "pages.dev", "workers.dev", "web.app",
  "firebaseapp.com", "appspot.com", "blogspot.com", "azurewebsites.net", "cloudfront.net", "amazonaws.com",
  "onrender.com", "fly.dev", "glitch.me", "wordpress.com", "wixsite.com", "squarespace.com", "myshopify.com",
]);

/** Names nobody may verify: test/special-use TLDs, example domains and the email providers' own trees. */
const RESERVED_TLDS = new Set(["localhost", "local", "test", "example", "invalid", "internal", "lan", "home", "corp", "arpa", "onion"]);
const RESERVED_TREES = ["example.com", "example.net", "example.org", "amazonses.com", "amazonaws.com", "simulator.amazonses.com"];

/** True when the name itself is on the Public Suffix List (ICANN or private section). */
export function isListedPublicSuffix(asciiDomain: string): boolean {
  const parsed = parseDomain(asciiDomain, { allowPrivateDomains: true, extractHostname: false });
  return parsed.publicSuffix === asciiDomain || parsed.domain === null;
}

function underTree(domain: string, tree: string) {
  return domain === tree || domain.endsWith(`.${tree}`);
}

export function normalizeSendingDomain(input: unknown): { ok: true; value: NormalizedDomain } | { ok: false; code: DomainNormalizationError } {
  const fail = (code: DomainNormalizationError) => ({ ok: false as const, code });
  if (typeof input !== "string") return fail("DOMAIN_INVALID");
  let text = input.trim();
  if (!text || text.length > 300) return fail("DOMAIN_INVALID");
  // Schemes, paths, ports, user info, addresses and wildcards are not domains.
  if (/[\s/@:*?#\\[\]<>"'`,;]/.test(text)) return fail("DOMAIN_INVALID");
  text = text.replace(/\.$/, "");
  if (!text || text.startsWith(".") || text.includes("..")) return fail("DOMAIN_INVALID");
  const ascii = domainToASCII(text.toLowerCase());
  if (!ascii || ascii.length > 253) return fail("DOMAIN_INVALID");
  const labels = ascii.split(".");
  if (labels.length < 2 || labels.some(label => !LABEL.test(label))) return fail("DOMAIN_INVALID");
  // IP literals (all-numeric last label) are not domains.
  if (/^[0-9]+$/.test(labels[labels.length - 1])) return fail("DOMAIN_INVALID");
  if (isPlatformDomain(ascii)) return fail("DOMAIN_PLATFORM_RESERVED");
  if (RESERVED_TLDS.has(labels[labels.length - 1]) || RESERVED_TREES.some(tree => underTree(ascii, tree))) return fail("DOMAIN_RESERVED");
  if (PUBLIC_SUFFIXES.has(ascii) || isListedPublicSuffix(ascii)) return fail("DOMAIN_PUBLIC_SUFFIX");
  const unicode = domainToUnicode(ascii) || ascii;
  return { ok: true, value: { domain: ascii, displayDomain: unicode } };
}

export const DEFAULT_MAIL_FROM_PREFIX = "bounce";

/** The MAIL FROM label (Q5: `bounce` unless the client's DNS already uses that name). */
export function normalizeMailFromPrefix(input: unknown): string | null {
  if (input === undefined || input === null || input === "") return DEFAULT_MAIL_FROM_PREFIX;
  if (typeof input !== "string") return null;
  const label = input.trim().toLowerCase();
  if (!LABEL.test(label) || label.length > 40) return null;
  // DKIM and DMARC names are not MAIL FROM names.
  if (label.startsWith("_") || label === "www" || label === "mail") return null;
  return label;
}

export function mailFromDomainFor(domain: string, prefix: string) {
  return `${prefix}.${domain}`;
}

/** Every parent of a name (excluding itself): mail.acme.co.in -> acme.co.in, co.in, in. */
export function parentDomains(domain: string): string[] {
  const labels = domain.split(".");
  const parents: string[] = [];
  for (let i = 1; i < labels.length; i++) parents.push(labels.slice(i).join("."));
  return parents;
}
