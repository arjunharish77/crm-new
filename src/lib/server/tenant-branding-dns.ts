import { Resolver } from "node:dns/promises";
import { canonicalCrmOrigin } from "./tenant-branding-rules";
import type { BrandingRow } from "./tenant-branding-read";

const cache = new Map<string, { valid: boolean; until: number }>();

export async function checkBrandingDns(row: Pick<BrandingRow, "domainHostname" | "domainToken">, cached = false) {
  if (!row.domainHostname || !row.domainToken) return false;
  const key = `${row.domainHostname}:${row.domainToken}`;
  const existing = cache.get(key);
  if (cached && existing && existing.until > Date.now()) return existing.valid;
  const resolver = new Resolver({ timeout: 2500, tries: 1 });
  let valid = false;
  try {
    const [txt, cname] = await Promise.all([
      resolver.resolveTxt(`_unnatify-verification.${row.domainHostname}`),
      resolver.resolveCname(row.domainHostname),
    ]);
    const target = new URL(canonicalCrmOrigin()).hostname;
    valid = txt.some(parts => parts.join("") === `unnatify-verification=${row.domainToken}`)
      && cname.some(host => host.toLowerCase().replace(/\.$/, "") === target);
  } catch { valid = false; }
  finally { resolver.cancel(); }
  if (cache.size >= 500) cache.delete(cache.keys().next().value!);
  cache.set(key, { valid, until: Date.now() + (valid ? 60_000 : 5_000) });
  return valid;
}
