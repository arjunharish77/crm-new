import { describe, expect, it } from "vitest";
import { containsUrlMask, isSensitiveUrlParam, maskSensitiveUrl, SENSITIVE_URL_PARAMS, URL_MASK } from "@/lib/url-masking";

describe("maskSensitiveUrl", () => {
  it("masks the LeadSquared xapikey and keeps the other parameters as typed", () => {
    const url = "https://lapps-in21.leadsquared.com/executebylapptoken?name=da_123_abc&stage=Live&xapikey=402809e9abcdef0123456789&excludemetainresponse=1";
    expect(maskSensitiveUrl(url)).toBe("https://lapps-in21.leadsquared.com/executebylapptoken?name=da_123_abc&stage=Live&xapikey=••••&excludemetainresponse=1");
  });

  it("masks every listed name, case-insensitively", () => {
    for (const name of SENSITIVE_URL_PARAMS) {
      const masked = maskSensitiveUrl(`https://h.example/p?${name.toUpperCase()}=s3cr3t&keep=1`);
      expect([name, masked]).toEqual([name, `https://h.example/p?${name.toUpperCase()}=${URL_MASK}&keep=1`]);
    }
  });

  it("ignores - and _ in names, and decodes percent-encoded names", () => {
    expect(isSensitiveUrlParam("Api-Key")).toBe(true);
    expect(isSensitiveUrlParam("X_API_KEY")).toBe(true);
    expect(isSensitiveUrlParam("access%5Ftoken")).toBe(true);
    expect(isSensitiveUrlParam("name")).toBe(false);
    expect(isSensitiveUrlParam("stage")).toBe(false);
    expect(isSensitiveUrlParam("keyword")).toBe(false);
  });

  it("masks repeated parameters and parameters with encoded values", () => {
    expect(maskSensitiveUrl("https://h.example/?token=a%20b&token=c&q=x%20y")).toBe("https://h.example/?token=••••&token=••••&q=x%20y");
  });

  it("masks userinfo", () => {
    expect(maskSensitiveUrl("https://user:p%40ss@api.example.com:8443/path?x=1")).toBe("https://••••@api.example.com:8443/path?x=1");
    expect(maskSensitiveUrl("https://user@api.example.com")).toBe("https://••••@api.example.com");
    expect(maskSensitiveUrl("https://api.example.com/a@b")).toBe("https://api.example.com/a@b");
  });

  it("masks sensitive pairs in the fragment too", () => {
    expect(maskSensitiveUrl("https://h.example/cb#access_token=abc&state=1")).toBe("https://h.example/cb#access_token=••••&state=1");
    expect(maskSensitiveUrl("https://h.example/docs#section-2")).toBe("https://h.example/docs#section-2");
  });

  it("leaves URLs without credentials, empty values and names without values unchanged", () => {
    expect(maskSensitiveUrl("https://erp.example/leads")).toBe("https://erp.example/leads");
    expect(maskSensitiveUrl("https://erp.example/leads?token=&flag&key")).toBe("https://erp.example/leads?token=&flag&key");
  });

  it("works on text that does not parse as a URL, and on empty input", () => {
    expect(maskSensitiveUrl("not a url?apikey=abc")).toBe("not a url?apikey=••••");
    expect(maskSensitiveUrl("")).toBe("");
    expect(maskSensitiveUrl(null)).toBe("");
    expect(maskSensitiveUrl(42)).toBe("");
  });

  it("is idempotent and detectable", () => {
    const once = maskSensitiveUrl("https://u:p@h.example/?apikey=abc");
    expect(maskSensitiveUrl(once)).toBe(once);
    expect(containsUrlMask(once)).toBe(true);
    expect(containsUrlMask("https://h.example/?apikey=abc")).toBe(false);
  });
});
