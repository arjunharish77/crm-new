import { describe, expect, it, vi } from "vitest";
import { isQueryableName, runDnsAdvisory, type DnsResolverLike } from "@/lib/server/comm-domain-dns";
import { buildDnsRecords, MAIL_FROM_MX_HOST, MAIL_FROM_SPF } from "@/lib/communication-domains/records";

// P2 domain setup (Q6): advisory DNS checks with a fake resolver. DNS only; no HTTP; every name
// queried is under the registered domain; timeouts never throw.
const tokens = ["tok1".padEnd(32, "a"), "tok2".padEnd(32, "b"), "tok3".padEnd(32, "c")];
const records = buildDnsRecords({ domain: "acme.com", mailFromDomain: "bounce.acme.com", dkimTokens: tokens, dkimSigningHostedZone: "dkim.amazonses.com" });
const missing = () => Object.assign(new Error("not found"), { code: "ENOTFOUND" });

function resolver(table: { cname?: Record<string, string[]>; mx?: Record<string, Array<{ exchange: string; priority: number }>>; txt?: Record<string, string[][]>; a?: Record<string, string[]> }, behaviour: Partial<Record<keyof DnsResolverLike, (name: string) => Promise<any>>> = {}): DnsResolverLike & { names: string[] } {
  const names: string[] = [];
  const pick = <T>(map: Record<string, T> | undefined, name: string) => {
    names.push(name);
    const value = map?.[name];
    if (value === undefined) return Promise.reject(missing());
    return Promise.resolve(value);
  };
  return {
    names,
    resolveCname: behaviour.resolveCname ?? (name => pick(table.cname, name)),
    resolveMx: behaviour.resolveMx ?? (name => pick(table.mx, name)),
    resolveTxt: behaviour.resolveTxt ?? (name => pick(table.txt, name)),
    resolve4: behaviour.resolve4 ?? (name => pick(table.a, name)),
  };
}

describe("advisory DNS checks", () => {
  it("reports each record found, the DMARC policy read only, and no hints when all is right", async () => {
    const fake = resolver({
      cname: Object.fromEntries(tokens.map(t => [`${t}._domainkey.acme.com`, [`${t}.dkim.amazonses.com.`]])),
      mx: { "bounce.acme.com": [{ exchange: MAIL_FROM_MX_HOST, priority: 10 }] },
      txt: { "bounce.acme.com": [[MAIL_FROM_SPF]], "_dmarc.acme.com": [["v=DMARC1; p=reject; aspf=s"]] },
    });
    const advisory = await runDnsAdvisory({ domain: "acme.com", records, resolver: fake });
    expect(advisory.records.map(r => r.status)).toEqual(["FOUND", "FOUND", "FOUND", "FOUND", "FOUND"]);
    expect(advisory.hints).toEqual([]);
    expect(advisory.dmarc).toEqual({ found: true, policy: "reject", aspf: "s", adkim: null });
    expect(fake.names.every(name => name === "acme.com" || name.endsWith(".acme.com"))).toBe(true);
  });

  it("spots a doubled suffix and a proxied/flattened DKIM name", async () => {
    const fake = resolver({
      cname: { [`${tokens[0]}._domainkey.acme.com.acme.com`]: [`${tokens[0]}.dkim.amazonses.com`] },
      a: { [`${tokens[1]}._domainkey.acme.com`]: ["104.16.0.1"] },
    });
    const advisory = await runDnsAdvisory({ domain: "acme.com", records, resolver: fake });
    expect(advisory.records.slice(0, 3).map(r => r.status)).toEqual(["NOT_FOUND", "NOT_FOUND", "NOT_FOUND"]);
    expect(advisory.hints).toEqual(expect.arrayContaining(["DKIM_DOUBLED_SUFFIX", "DKIM_FLATTENED_OR_PROXIED"]));
    expect(advisory.dmarc).toEqual({ found: false, policy: null, aspf: null, adkim: null });
  });

  it("flags an existing MX and a second SPF on the bounce subdomain instead of replacing them", async () => {
    const fake = resolver({
      mx: { "bounce.acme.com": [{ exchange: "mx.other-provider.com.", priority: 5 }] },
      txt: { "bounce.acme.com": [["v=spf1 include:_spf.google.com ~all"], [MAIL_FROM_SPF]] },
    });
    const advisory = await runDnsAdvisory({ domain: "acme.com", records, resolver: fake });
    expect(advisory.records.find(r => r.key === "mail-from-mx")).toMatchObject({ status: "DIFFERENT", seen: ["mx.other-provider.com"] });
    expect(advisory.records.find(r => r.key === "mail-from-spf")?.status).toBe("DIFFERENT");
    expect(advisory.hints).toEqual(expect.arrayContaining(["MAIL_FROM_MX_CONFLICT", "MAIL_FROM_SECOND_SPF"]));
  });

  it("an SPF without amazonses.com is a conflict hint; a wrong DKIM value is DIFFERENT", async () => {
    const fake = resolver({
      cname: { [`${tokens[0]}._domainkey.acme.com`]: ["something.else.com"] },
      txt: { "bounce.acme.com": [["v=spf1 -all"]] },
    });
    const advisory = await runDnsAdvisory({ domain: "acme.com", records, resolver: fake });
    expect(advisory.records[0].status).toBe("DIFFERENT");
    expect(advisory.hints).toContain("MAIL_FROM_SPF_CONFLICT");
  });

  it("a slow or failing resolver yields LOOKUP_FAILED and a hint, within the deadline, never a throw", async () => {
    const hang = () => new Promise<never>(() => undefined);
    const fake = resolver({}, { resolveCname: hang, resolveMx: () => Promise.reject(Object.assign(new Error("x"), { code: "ESERVFAIL" })), resolveTxt: hang, resolve4: hang });
    const started = Date.now();
    const advisory = await runDnsAdvisory({ domain: "acme.com", records, resolver: fake, timeoutMs: 30, deadlineMs: 200 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(advisory.records.every(r => r.status === "LOOKUP_FAILED")).toBe(true);
    expect(advisory.hints).toContain("DNS_LOOKUP_FAILED");
    expect(advisory.dmarc).toBeNull();
  });

  it("never queries a name outside the registered domain (no SSRF through DNS records)", async () => {
    const fake = resolver({});
    const spy = vi.spyOn(fake, "resolveCname");
    const hostile = [{ ...records[0], name: "169.254.169.254" }, { ...records[1], name: "internal.corp" }];
    const advisory = await runDnsAdvisory({ domain: "acme.com", records: hostile, resolver: fake });
    expect(spy).not.toHaveBeenCalled();
    expect(advisory.records.map(r => r.status)).toEqual(["LOOKUP_FAILED", "LOOKUP_FAILED"]);
    expect(isQueryableName("x._domainkey.acme.com", "acme.com")).toBe(true);
    expect(isQueryableName("acme.com.evil.com", "acme.com")).toBe(false);
    expect(isQueryableName("10.0.0.1", "acme.com")).toBe(false);
  });
});
