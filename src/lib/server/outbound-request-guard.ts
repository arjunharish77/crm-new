// F07 fix (WP06): tenant-configurable outbound destinations (webhook subscriptions, marketplace
// app webhooks, AI provider endpoints, HTTP communication connectors) previously had no
// validation beyond "non-empty URL" before this server fetched them -- confirmed by the audit as
// exploitable SSRF, most severely via the webhook test-delivery console, which echoes the raw
// response body back to the caller (a read oracle for anything the server can reach). This is
// the shared guard every tenant-controlled fetch destination in this codebase should go through.
//
// Deliberately NOT applied to genuinely administrator-owned internal connectors (e.g. the ML
// service, configured only via a server env var, never by a tenant) -- see ml-service-client.ts,
// which is unaffected by this module. That's the "separate administrator-owned connector policy"
// carve-out the audit itself describes, not an oversight.
import dns from "node:dns/promises";
import net from "node:net";

export class UnsafeDestinationError extends Error {
  // "UNRESOLVED": the host name has no DNS answer. Callers that talk to admins may say "not found";
  // the public message stays the same for every refusal.
  reason: "UNRESOLVED" | "REFUSED";
  constructor(message: string, reason: "UNRESOLVED" | "REFUSED" = "REFUSED") {
    super(message);
    this.name = "UnsafeDestinationError";
    this.reason = reason;
  }
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

function inIpv4Range(ip: string, base: string, prefixLength: number): boolean {
  const ipInt = ipv4ToInt(ip);
  const baseInt = ipv4ToInt(base);
  if (ipInt === null || baseInt === null) return false;
  const mask = prefixLength === 0 ? 0 : (0xffffffff << (32 - prefixLength)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

// IPv4 ranges that must never be reachable from a tenant-supplied destination: loopback, private
// (RFC1918), link-local (includes the 169.254.169.254 cloud-metadata address every major
// provider uses), "this network", and shared carrier-grade NAT space.
const BLOCKED_IPV4_RANGES: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

function isBlockedIpv4(ip: string): boolean {
  return BLOCKED_IPV4_RANGES.some(([base, prefix]) => inIpv4Range(ip, base, prefix));
}

// IPv6 is an allowlist: only global unicast (2000::/3) is reachable. Everything else -- loopback,
// link-local, ULA, multicast, site-local, and the forms that embed an IPv4 address (::127.0.0.1,
// ::ffff:0:a.b.c.d, 64:ff9b::/96 NAT64) -- sits outside it. Inside it, the tunnelling and
// documentation ranges that can embed or hide internal addresses are still refused.
function isBlockedIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase();
  // IPv4-mapped (::ffff:a.b.c.d or its hex form ::ffff:7f00:1): judge by the embedded IPv4 address.
  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isBlockedIpv4(mapped[1]);
  const mappedHex = normalized.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const high = parseInt(mappedHex[1], 16);
    const low = parseInt(mappedHex[2], 16);
    return isBlockedIpv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  const bytes = ipv6ToBytes(normalized);
  if (!bytes) return true;
  if ((bytes[0] & 0xe0) !== 0x20) return true; // not 2000::/3
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return true; // 2002::/16 6to4
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0 && bytes[3] === 0) return true; // 2001::/32 Teredo
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) return true; // 2001:db8::/32 documentation
  return false;
}

// Expands a (possibly "::"-compressed) IPv6 text address to 16 bytes; null if it isn't one.
function ipv6ToBytes(ip: string): number[] | null {
  if (net.isIP(ip) !== 6) return null;
  let text = ip.split("%")[0];
  const tail = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const v4 = ipv4ToInt(tail[1]);
    if (v4 === null) return null;
    text = text.slice(0, -tail[1].length) + `${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const [head, rest] = text.split("::");
  const headParts = head ? head.split(":") : [];
  const restParts = rest === undefined ? [] : rest ? rest.split(":") : [];
  const fill = rest === undefined ? 0 : 8 - headParts.length - restParts.length;
  const groups = [...headParts, ...Array(Math.max(fill, 0)).fill("0"), ...restParts];
  if (groups.length !== 8) return null;
  const bytes: number[] = [];
  for (const group of groups) {
    const value = parseInt(group, 16);
    if (Number.isNaN(value)) return null;
    bytes.push(value >> 8, value & 255);
  }
  return bytes;
}

function isBlockedIp(ip: string): boolean {
  const kind = net.isIP(ip);
  if (kind === 4) return isBlockedIpv4(ip);
  if (kind === 6) return isBlockedIpv6(ip);
  return true; // Not a parseable IP at all -- fail closed rather than let something unexpected through.
}

const BLOCKED_HOSTNAMES = new Set(["localhost", "localhost.localdomain", "metadata.google.internal"]);

export type SafeDestination = { url: URL; hostname: string; addresses: Array<{ address: string; family: 4 | 6 }> };

// Validates a tenant-supplied destination URL: scheme, and every DNS-resolved address (so
// "myhost.example.com" that currently resolves to a private IP is caught, not just literal IPs).
// Call this immediately before each actual request, not only at configuration-save time -- a
// hostname's DNS record can change between when a webhook URL was saved and when it's used.
// Returns what it checked, so the caller can connect to exactly those addresses (safe-fetch.ts
// pins the connection to them, so a DNS answer that flips after this check can't reach an
// internal address).
export async function resolveSafeOutboundDestination(rawUrl: string): Promise<SafeDestination> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeDestinationError("Destination is not a valid URL");
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new UnsafeDestinationError("Only http/https destinations are allowed");
  }

  // URL.hostname keeps the brackets of an IPv6 literal; strip them so net.isIP sees the address.
  const hostname = url.hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (BLOCKED_HOSTNAMES.has(hostname)) {
    throw new UnsafeDestinationError("This destination is not allowed");
  }

  // A literal IP in the URL itself (bypasses DNS lookup entirely).
  const literal = net.isIP(hostname);
  if (literal) {
    if (isBlockedIp(hostname)) throw new UnsafeDestinationError("This destination is not allowed");
    return { url, hostname, addresses: [{ address: hostname, family: literal === 6 ? 6 : 4 }] };
  }

  let addresses: { address: string; family: number }[];
  try {
    addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new UnsafeDestinationError("This destination is not allowed", "UNRESOLVED");
  }
  if (!addresses.length) {
    throw new UnsafeDestinationError("This destination is not allowed", "UNRESOLVED");
  }
  for (const { address } of addresses) {
    if (isBlockedIp(address)) {
      throw new UnsafeDestinationError("This destination is not allowed");
    }
  }
  return { url, hostname, addresses: addresses.map(({ address, family }) => ({ address, family: family === 6 ? 6 : 4 })) };
}

export async function assertSafeOutboundUrl(rawUrl: string): Promise<void> {
  await resolveSafeOutboundDestination(rawUrl);
}

// A tenant's SMTP connector (host + port) is a destination the worker connects to, exactly like
// a webhook URL. Only ordinary mail ports are allowed (so the connector can't be used to probe
// postgres:5432, redis:6379 or the ML service), and only public addresses. The vetted address is
// returned so the caller connects to THAT address (with `servername` for TLS), and a DNS answer
// that changes between this check and the connection can't swap in an internal address.
export const ALLOWED_SMTP_PORTS: readonly number[] = [25, 465, 587, 2525];

const HOSTNAME_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export async function assertSafeSmtpDestination(host: string, port: number): Promise<{ address: string; servername: string }> {
  if (!Number.isInteger(port) || !ALLOWED_SMTP_PORTS.includes(port)) {
    throw new UnsafeDestinationError(`SMTP port must be one of ${ALLOWED_SMTP_PORTS.join(", ")}`);
  }
  const hostname = String(host ?? "").trim().toLowerCase().replace(/\.$/, "").replace(/^\[(.*)\]$/, "$1");
  if (!hostname) throw new UnsafeDestinationError("SMTP host is required");
  if (BLOCKED_HOSTNAMES.has(hostname)) throw new UnsafeDestinationError("This destination is not allowed");

  if (net.isIP(hostname)) {
    if (isBlockedIp(hostname)) throw new UnsafeDestinationError("This destination is not allowed");
    return { address: hostname, servername: hostname };
  }
  if (!HOSTNAME_PATTERN.test(hostname)) throw new UnsafeDestinationError("SMTP host is not a valid host name");

  let addresses: { address: string }[];
  try {
    addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new UnsafeDestinationError("SMTP host could not be resolved");
  }
  if (!addresses.length) throw new UnsafeDestinationError("SMTP host could not be resolved");
  for (const { address } of addresses) {
    if (isBlockedIp(address)) throw new UnsafeDestinationError("This destination resolves to a disallowed address");
  }
  return { address: addresses[0].address, servername: hostname };
}
