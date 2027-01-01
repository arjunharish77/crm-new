import { isIPv6 } from "node:net";

// The connecting client's address. Caddy is the only ingress (deploy/vps/docker-compose.yml
// publishes no other port) and, from Caddy 2.5, replaces X-Forwarded-For sent by an untrusted
// client with the real remote address, so the first entry is the client (audit SEC-20). Put a
// CDN or load balancer in front of Caddy and this must change first: rate limits, API-key IP
// lists and the workspace sign-in allowlist all depend on it.
export function clientIpFromHeaders(headers: Headers): string | null {
  const forwardedFor = headers.get("x-forwarded-for");
  if (forwardedFor) return forwardedFor.split(",")[0]!.trim() || null;
  const realIp = headers.get("x-real-ip");
  return realIp?.trim() || null;
}

/** Who is on the other side, as far as an address says, for counting only (never for an allowlist or a log): a home has a whole /64 of IPv6, so all of it counts as one. */
export function connectionOf(ip: string): string {
  const plain = ip.split("%")[0];
  if (!isIPv6(plain)) return ip;
  // The browser way of writing it: lower case, no zeros in front, one gap at most.
  const [start, end] = new URL(`http://[${plain}]`).hostname.slice(1, -1).split("::").map((part) => (part ? part.split(":") : []));
  const groups = end ? [...start, ...Array<string>(8 - start.length - end.length).fill("0"), ...end] : start;
  // An IPv4 address written as one of IPv6.
  if (groups.slice(0, 6).join(":") === "0:0:0:0:0:ffff") return groups.slice(6).flatMap((group) => { const value = parseInt(group, 16); return [value >> 8, value & 255]; }).join(".");
  return `${groups.slice(0, 4).join(":")}::/64`;
}
