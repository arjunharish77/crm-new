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
