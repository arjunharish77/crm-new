import { describe, expect, it } from "vitest";
import { callUpdateSamples, SAMPLE_CALL_UPDATE } from "@/lib/server/telephony-samples";
import { normalizeCallUpdate, parseCallUpdateRequest } from "@/lib/server/telephony-call-updates";
import { DEFAULT_CALL_STATUS_MAPPINGS, DEFAULT_CALL_UPDATE_FIELD_MAP } from "@/lib/telephony-config";

const CALL_URL = "https://crm.example.com/api/integrations/telephony/webhook/u/setting-1/token-1";
const SIGNED_URL = "https://crm.example.com/api/integrations/telephony/webhook";
const options = (fieldMap: typeof DEFAULT_CALL_UPDATE_FIELD_MAP) => ({ fieldMap, statusMappings: DEFAULT_CALL_STATUS_MAPPINGS, country: "IN" as const, timeZone: "Asia/Kolkata" });
const build = (fieldMap = DEFAULT_CALL_UPDATE_FIELD_MAP, callUpdateUrl: string | null = CALL_URL) =>
  callUpdateSamples({ callUpdateUrl, signedUrl: SIGNED_URL, fieldMap, tenantId: "tenant-1" });

describe("telephony call-update samples", () => {
  const fieldMap = { ...DEFAULT_CALL_UPDATE_FIELD_MAP, providerCallId: "callid", status: "dialstatus", from: "callfrom" };

  it("uses the workspace's field names, and each sample parses back to the same call", () => {
    const samples = build(fieldMap);
    expect(samples.map((sample) => sample.id)).toEqual(["secret-json", "secret-form", "secret-get", "signed-json"]);
    for (const id of ["secret-json", "secret-form"] as const) {
      const sample = samples.find((item) => item.id === id)!;
      const parsed = parseCallUpdateRequest({ method: "POST", contentType: sample.contentType!, rawBody: sample.body!, query: new URLSearchParams() })!;
      expect(normalizeCallUpdate(parsed, options(fieldMap))).toMatchObject({
        crmCallId: SAMPLE_CALL_UPDATE.crmCallId, providerCallId: "MC-1001", status: "completed", fromNumber: "+919876543210", toNumber: "+918045000000",
        direction: "OUTBOUND", duration: 80, ringSeconds: 15, agentKey: "201", recordingUrl: SAMPLE_CALL_UPDATE.recordingUrl,
      });
    }
    const get = samples.find((sample) => sample.id === "secret-get")!;
    const parsedGet = parseCallUpdateRequest({ method: "GET", contentType: "", rawBody: "", query: new URL(get.url).searchParams })!;
    expect(new URL(get.url).searchParams.get("callid")).toBe("MC-1001");
    expect(get.body).toBeNull();
    expect(normalizeCallUpdate(parsedGet, options(fieldMap))).toMatchObject({ providerCallId: "MC-1001", status: "completed" });
  });

  it("nests dotted field names in JSON and leaves out the flat samples that cannot carry them", () => {
    const nested = { ...DEFAULT_CALL_UPDATE_FIELD_MAP, status: "call.status", providerCallId: "call.id" };
    const samples = build(nested);
    expect(samples.map((sample) => sample.id)).toEqual(["secret-json", "signed-json"]);
    const json = samples[0];
    const parsed = parseCallUpdateRequest({ method: "POST", contentType: "application/json", rawBody: json.body!, query: new URLSearchParams() })!;
    expect(normalizeCallUpdate(parsed, options(nested))).toMatchObject({ providerCallId: "MC-1001", status: "completed" });
  });

  it("builds curl commands that post to the secret URL", () => {
    const samples = build(fieldMap);
    expect(samples.find((sample) => sample.id === "secret-json")!.curl).toContain(`curl -sS -X POST '${CALL_URL}'`);
    const form = samples.find((sample) => sample.id === "secret-form")!;
    expect(form.curl).toContain("--data-urlencode 'callid=MC-1001'");
    expect(form.curl).toContain("--data-urlencode 'dialstatus=ANSWER'");
    expect(samples.find((sample) => sample.id === "secret-get")!.curl).toContain("callid=MC-1001");
  });

  it("computes the signature in the shell for the signed sample", () => {
    const signed = build(fieldMap).find((sample) => sample.id === "signed-json")!;
    expect(signed.url).toBe(SIGNED_URL);
    expect(signed.curl).toContain("openssl dgst -sha256 -hmac");
    expect(signed.curl).toContain('"x-webhook-signature: $SIG"');
    expect(JSON.parse(signed.body!)).toMatchObject({ tenantId: "tenant-1", callId: "MC-1001", direction: "INBOUND" });
  });

  it("leaves out secret-URL samples when the workspace has no URL yet", () => {
    expect(build(fieldMap, null).map((sample) => sample.id)).toEqual(["signed-json"]);
  });

  it("quotes single quotes safely in curl", () => {
    const samples = build({ ...fieldMap, status: "it's" });
    expect(samples.find((sample) => sample.id === "secret-form")!.curl).toContain(`'it'\\''s=ANSWER'`);
  });
});
