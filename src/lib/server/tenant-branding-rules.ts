import { domainToASCII } from "node:url";
import { isIP } from "node:net";
import { parse } from "tldts";

export class BrandingError extends Error {
  constructor(public code: string, message: string, public status = 400) { super(message); }
}

export function canonicalCrmOrigin() {
  const url = new URL(process.env.APP_URL || "http://localhost:3000");
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new BrandingError("PLATFORM_URL_INVALID", "The platform address needs to be configured.", 503);
  return url.origin;
}

export function requestHostname(request: Request) {
  const value = request.headers.get("host") || new URL(request.url).host;
  if (!value || /[\s/@\\,?#]/.test(value)) return "";
  try { return new URL(`http://${value}`).hostname.toLowerCase().replace(/\.$/, ""); } catch { return ""; }
}

export function isPlatformHostname(hostname: string) {
  const platform = new URL(canonicalCrmOrigin()).hostname;
  const configured = [platform, process.env.APP_DOMAIN, process.env.API_DOMAIN, "web", "localhost", "127.0.0.1", "[::1]"];
  return configured.some(value => value?.toLowerCase() === hostname);
}

export function normalizeTenantSubdomain(input: unknown) {
  if (typeof input !== "string" || !input.trim() || input.length > 253 || /[\s/:@*?#\\[\]<>"'`,;]/.test(input.trim())) throw new BrandingError("DOMAIN_INVALID", "Enter a subdomain such as crm.yourcompany.com, without https:// or a path.");
  const host = domainToASCII(input.trim().toLowerCase().replace(/\.$/, ""));
  const parsed = parse(host, { allowPrivateDomains: true, extractHostname: false });
  if (!host || isIP(host) || host.split(".").some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) || !parsed.domain || !parsed.isIcann || !parsed.subdomain) throw new BrandingError("SUBDOMAIN_REQUIRED", "Use a subdomain such as crm.yourcompany.com. Root domains are not supported.");
  const reserved = [new URL(canonicalCrmOrigin()).hostname, process.env.APP_DOMAIN, process.env.API_DOMAIN, process.env.UNNATIVIDYA_DOMAIN].filter(Boolean) as string[];
  const platformDomain = parse(new URL(canonicalCrmOrigin()).hostname).domain;
  if ((platformDomain && parsed.domain === platformDomain) || reserved.some(value => host === value || host.endsWith(`.${value}`))) throw new BrandingError("DOMAIN_RESERVED", "Use a subdomain on your organisation's own domain.");
  return host;
}

export function dnsInstructions(hostname: string, token: string) {
  const target = new URL(canonicalCrmOrigin()).hostname;
  if (new URL(canonicalCrmOrigin()).protocol !== "https:" || isIP(target) || !target.includes(".")) throw new BrandingError("PUBLIC_PLATFORM_URL_REQUIRED", "Configure APP_URL with the public HTTPS CRM address before connecting a custom domain.", 503);
  return [
    { type: "CNAME" as const, name: hostname, value: target },
    { type: "TXT" as const, name: `_unnatify-verification.${hostname}`, value: `unnatify-verification=${token}` },
  ];
}
