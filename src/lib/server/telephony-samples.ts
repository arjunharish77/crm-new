import type { CallUpdateField, CallUpdateFieldMap } from "@/lib/telephony-config";

export type TelephonySample = {
  id: "secret-json" | "secret-form" | "secret-get" | "signed-json";
  title: string;
  method: "GET" | "POST";
  contentType: string | null;
  body: string | null;
  url: string;
  curl: string;
};

// One fixed fake call. Each value is placed under the workspace's own field name, so a sample
// copied into a terminal parses back to this call.
export const SAMPLE_CALL_UPDATE: Record<CallUpdateField, string> = {
  crmCallId: "7d9e4a20-1111-4222-8333-444455556666",
  providerCallId: "MC-1001",
  direction: "outbound",
  from: "9876543210",
  to: "8045000000",
  status: "ANSWER",
  duration: "80",
  ringTime: "15",
  recordingUrl: "https://recordings.example.com/MC-1001.mp3",
  agentId: "201",
  startedAt: "2026-12-08 14:05:00",
  endedAt: "2026-12-08 14:06:35",
};

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

const sampleEntries = (fieldMap: CallUpdateFieldMap) =>
  (Object.keys(SAMPLE_CALL_UPDATE) as CallUpdateField[]).map((field) => ({ name: fieldMap[field], value: SAMPLE_CALL_UPDATE[field] }));

// A dotted field name ("call.status") reads from nested JSON, so the JSON sample nests it.
function nestedBody(entries: Array<{ name: string; value: string }>): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  for (const { name, value } of entries) {
    const steps = name.split(".").map((step) => step.trim()).filter(Boolean);
    let target = root;
    steps.slice(0, -1).forEach((step) => {
      const next = target[step];
      target = typeof next === "object" && next !== null ? (next as Record<string, unknown>) : (target[step] = {}) as Record<string, unknown>;
    });
    const last = steps[steps.length - 1];
    if (last) target[last] = value;
  }
  return root;
}

export function callUpdateSamples(input: { callUpdateUrl: string | null; signedUrl: string; fieldMap: CallUpdateFieldMap; tenantId: string }): TelephonySample[] {
  const samples: TelephonySample[] = [];
  const entries = sampleEntries(input.fieldMap);
  if (input.callUpdateUrl) {
    const url = input.callUpdateUrl;
    const jsonBody = JSON.stringify(nestedBody(entries));
    samples.push({
      id: "secret-json", title: "Secret URL, JSON", method: "POST", contentType: "application/json", body: jsonBody, url,
      curl: [`curl -sS -X POST ${shellQuote(url)}`, `-H 'Content-Type: application/json'`, `--data ${shellQuote(jsonBody)}`].join(" \\\n  "),
    });
    // Form and query fields are flat, so a dotted name (which means "inside JSON") can't be sent that way.
    if (!entries.some((entry) => entry.name.includes("."))) {
      const form = new URLSearchParams(entries.map((entry) => [entry.name, entry.value])).toString();
      samples.push({
        id: "secret-form", title: "Secret URL, form", method: "POST", contentType: "application/x-www-form-urlencoded", body: form, url,
        curl: [`curl -sS -X POST ${shellQuote(url)}`, ...entries.map((entry) => `--data-urlencode ${shellQuote(`${entry.name}=${entry.value}`)}`)].join(" \\\n  "),
      });
      const getUrl = new URL(url);
      for (const entry of entries) getUrl.searchParams.set(entry.name, entry.value);
      samples.push({
        id: "secret-get", title: "Secret URL, GET", method: "GET", contentType: null, body: null, url: getUrl.toString(),
        curl: `curl -sS ${shellQuote(getUrl.toString())}`,
      });
    }
  }
  // The signed endpoint reads the CRM's own field names, whatever the field mapping says.
  const signedBody = JSON.stringify({ tenantId: input.tenantId, callId: SAMPLE_CALL_UPDATE.providerCallId, direction: "INBOUND", fromNumber: SAMPLE_CALL_UPDATE.from, status: SAMPLE_CALL_UPDATE.status, duration: Number(SAMPLE_CALL_UPDATE.duration) });
  samples.push({
    id: "signed-json", title: "Signed JSON (advanced)", method: "POST", contentType: "application/json", body: signedBody, url: input.signedUrl,
    curl: [
      `BODY=${shellQuote(signedBody)}`,
      "TS=$(date +%s)",
      `SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" -hex | sed 's/^.* //')`,
      [`curl -sS -X POST ${shellQuote(input.signedUrl)}`, `-H 'content-type: application/json'`, `-H "x-webhook-timestamp: $TS"`, `-H "x-webhook-signature: $SIG"`, `--data "$BODY"`].join(" \\\n  "),
    ].join("\n"),
  });
  return samples;
}
