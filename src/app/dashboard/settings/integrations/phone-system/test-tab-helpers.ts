// Pure helpers for the Test tab: what is sent to the three test routes, and how their answers are
// worded for an admin. No React here, so it is unit-tested without a browser.
import { CRM_CALL_STATUS_LABELS, type CrmCallStatus, type StatusMapping } from "@/lib/telephony-config";
import { draftToPayload, type TelephonyDraft } from "./telephony-draft";

export type SimulatorContentType = "json" | "form" | "query";

export type BuiltRequest = { url: string; method: string; headers: Record<string, string>; body: string | null; unresolved: string[] };
export type PreviewResponse = {
  request: BuiltRequest | null;
  plivo: { from: string; agent: string; customer: string } | null;
  outcomePush: BuiltRequest | null;
  warnings: string[];
};
export type TestCallResponse = {
  provider?: string; executed?: boolean; success?: boolean; blocked?: boolean; blockReason?: string | null;
  providerResponse?: unknown; callLogId?: string | null; request?: Partial<BuiltRequest> | null;
};
export type SimulationResponse = {
  normalized: Record<string, unknown>;
  unmappedStatus: string | null;
  wouldMatch: { matchedBy: "crm-call-id" | "provider-call-id" | "provider-and-call-id" | "new"; callLogId: string | null; currentStatus: string | null };
  resultingStatus: string;
  direction?: string | null; leadId?: string | null; agentUserId?: string | null;
};
export type CallUpdateSample = { id: string; title: string; method: "GET" | "POST"; contentType: string | null; body: string | null; url: string; curl: string };

const clean = (value: string | undefined | null) => (value ?? "").trim();

// Preview: the unsaved draft goes in as `config`; the server merges it over the saved settings.
export function previewRequestBody(draft: TelephonyDraft, phoneNumber: string, leadId: string) {
  const lead = clean(leadId);
  return { config: draftToPayload(draft), phoneNumber: clean(phoneNumber), ...(lead ? { leadId: lead } : {}) };
}

// Test call: saved settings only, so the body carries no draft. `confirm` is always literally true.
export function testCallBody(phoneNumber: string, leadId: string) {
  const lead = clean(leadId);
  return { phoneNumber: clean(phoneNumber), ...(lead ? { leadId: lead } : {}), confirm: true as const };
}

// Simulator: only the three maps the simulator reads are sent, so unsaved edits are tried out.
export function simulateRequestBody(draft: TelephonyDraft, payload: string, contentType: SimulatorContentType) {
  return {
    payload,
    contentType,
    config: { callUpdateFieldMap: draft.callUpdateFieldMap, callStatusMappings: draft.callStatusMappings, userAgentMappings: draft.userAgentMappings },
  };
}

export function canPreview(phoneNumber: string) { return clean(phoneNumber).length > 0; }

// The test call button state: why it is disabled, or null when it can be used.
export function testCallDisabledReason(hasUnsavedChanges: boolean, phoneNumber: string): string | null {
  if (hasUnsavedChanges) return "Save your changes first. A test call uses your saved settings.";
  if (!clean(phoneNumber)) return "Enter a phone number to call.";
  return null;
}

export function confirmCallRequest(phoneNumber: string) {
  const number = clean(phoneNumber);
  return {
    title: "Place a real test call?",
    description: `This will really dial ${number} using your saved settings and ring the agent's phone first. Continue?`,
    confirmLabel: "Dial now",
  };
}

export function blockReasonMessage(reason: string | null | undefined): string {
  switch (reason) {
    case "TELEPHONY_NOT_ACTIVE": return "The phone connector is switched off (Enabled is off), so nothing was dialled. Turn it on and save to place calls.";
    case "SUPPRESSED": return "This number is on your do-not-call list, so nothing was dialled. Remove it from the list (Compliance & queues) to call it.";
    case "OPTED_OUT": return "The contact has opted out of phone contact, so nothing was dialled.";
    case "DO_NOT_CALL": return "The lead is marked Do not Call, so nothing was dialled.";
    case "QUIET_HOURS": return "It is inside your quiet hours, so nothing was dialled. Try again outside the window, or change it in Compliance & queues.";
    default: return "The call was blocked before dialling, so nothing was dialled.";
  }
}

export type CallOutcome = { tone: "success" | "warning" | "error"; title: string; detail: string };

export function describeTestCall(result: TestCallResponse): CallOutcome {
  if (result.blocked) return { tone: "warning", title: "Call blocked", detail: blockReasonMessage(result.blockReason) };
  if (result.success) return { tone: "success", title: "The provider accepted the call", detail: "Your phone (the agent's) should ring first. The call is in the call log marked as a test." };
  if (result.executed === false) return { tone: "error", title: "The call was not placed", detail: "The provider request was not sent. Check the provider settings and try again." };
  return { tone: "error", title: "The provider did not accept the call", detail: "The provider answered with an error. Its answer is shown below." };
}

type FetchError = { status?: number; originalMessage?: string; message?: string };

// What an admin should read when a test route fails (rate limit, permissions, bad input).
export function describeRouteError(error: unknown, what: "preview" | "test call" | "simulation" = "test call"): string {
  const e = (error ?? {}) as FetchError;
  if (e.status === 429) return "Too many test calls. You can place 5 a minute; wait a minute and try again.";
  if (e.status === 403) return "Only workspace admins can use the test tools.";
  if (e.status === 0) return "Could not reach the app server. Try again in a moment.";
  const message = clean(e.originalMessage) || clean(e.message);
  if (message && (e.status === 400 || e.status === 422)) return message;
  return `The ${what} failed${message ? `: ${message}` : ". Try again."}`;
}

export function formatBody(body: string | null | undefined): string {
  if (!body) return "";
  try { return JSON.stringify(JSON.parse(body), null, 2); } catch { return body; }
}

export function formatRequestText(request: Pick<BuiltRequest, "url" | "method" | "headers" | "body">): string {
  const lines = [`${request.method} ${request.url}`];
  for (const [name, value] of Object.entries(request.headers ?? {})) lines.push(`${name}: ${value}`);
  const body = formatBody(request.body);
  if (body) lines.push("", body);
  return lines.join("\n");
}

export function formatProviderResponse(value: unknown): string {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value === "string") return formatBody(value);
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

export function previewHasContent(preview: PreviewResponse): boolean {
  return !!(preview.request || preview.plivo || preview.outcomePush);
}

const MATCH_TEXT: Record<SimulationResponse["wouldMatch"]["matchedBy"], string> = {
  "crm-call-id": "It would update the existing call found by the id this app gave the provider.",
  "provider-call-id": "It would update the existing call found by the provider's own call id.",
  "provider-and-call-id": "It would update the existing call found by the provider and its call id.",
  new: "No existing call matches, so it would create a new call record.",
};

export function describeMatch(match: SimulationResponse["wouldMatch"]): string {
  const base = MATCH_TEXT[match.matchedBy] ?? MATCH_TEXT.new;
  return match.matchedBy !== "new" && match.currentStatus ? `${base} It is currently "${match.currentStatus}".` : base;
}

export function describeStatus(status: string): string {
  return (CRM_CALL_STATUS_LABELS as Record<string, string>)[status] ?? status;
}

export function describeUnmapped(unmapped: string | null): string | null {
  return unmapped ? `The status "${unmapped}" is not in your status table, so it is not turned into a CRM status.` : null;
}

// "Add a mapping for WORD": appends a row, never duplicating a word already mapped (case-insensitive).
export function addStatusMapping(rows: StatusMapping[], word: string, crm: CrmCallStatus): StatusMapping[] {
  const provider = clean(word).toLowerCase();
  if (!provider || rows.some((row) => row.provider.trim().toLowerCase() === provider)) return rows;
  return [...rows, { provider, crm }];
}

// A generated sample becomes the simulator's input: content type and the text to send.
export function sampleToSimulatorInput(sample: CallUpdateSample): { contentType: SimulatorContentType; payload: string } {
  if (sample.method === "GET") {
    const url = sample.url ?? "";
    const at = url.indexOf("?");
    return { contentType: "query", payload: at >= 0 ? url.slice(at + 1) : "" };
  }
  const type = (sample.contentType ?? "").toLowerCase();
  if (type.includes("x-www-form-urlencoded")) return { contentType: "form", payload: sample.body ?? "" };
  return { contentType: "json", payload: formatBody(sample.body) };
}

export function normalizedRows(normalized: Record<string, unknown>): Array<{ label: string; value: string }> {
  return Object.entries(normalized ?? {})
    .filter(([, value]) => value !== null && value !== undefined && value !== "")
    .map(([key, value]) => ({ label: key.replace(/([A-Z])/g, " $1").replace(/^./, (c) => c.toUpperCase()), value: typeof value === "object" ? JSON.stringify(value) : String(value) }));
}
