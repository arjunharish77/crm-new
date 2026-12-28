// The phone system settings' shared vocabulary. Client-safe: the settings screen and the server
// read the same shapes, and old saved shapes are read here rather than migrated.
export const TELEPHONY_PROVIDER_KINDS = ["plivo", "custom"] as const;
export type TelephonyProviderKind = (typeof TELEPHONY_PROVIDER_KINDS)[number];

export function telephonyProviderKind(provider: unknown): TelephonyProviderKind | null {
  const value = String(provider ?? "").trim().toLowerCase();
  if (!value) return null;
  return value === "plivo" ? "plivo" : "custom";
}

export const CRM_CALL_STATUSES = ["dialing", "ringing", "answered", "completed", "no-answer", "missed", "busy", "failed", "voicemail"] as const;
export type CrmCallStatus = (typeof CRM_CALL_STATUSES)[number];
const isCrmStatus = (value: string): value is CrmCallStatus => (CRM_CALL_STATUSES as readonly string[]).includes(value);

export const CRM_CALL_STATUS_LABELS: Record<CrmCallStatus, string> = {
  dialing: "Dialing",
  ringing: "Ringing",
  answered: "Answered",
  completed: "Completed",
  "no-answer": "No answer",
  missed: "Missed",
  busy: "Busy",
  failed: "Failed",
  voicemail: "Voicemail",
};

export type StatusMapping = { provider: string; crm: CrmCallStatus };
// Most diallers send one of these on their hang-up callback; ANSWER there means "was answered".
export const DEFAULT_CALL_STATUS_MAPPINGS: StatusMapping[] = [
  { provider: "answer", crm: "completed" }, { provider: "answered", crm: "completed" }, { provider: "completed", crm: "completed" },
  { provider: "noanswer", crm: "no-answer" }, { provider: "no answer", crm: "no-answer" }, { provider: "no-answer", crm: "no-answer" },
  { provider: "busy", crm: "busy" }, { provider: "failed", crm: "failed" }, { provider: "cancel", crm: "missed" },
  { provider: "missed", crm: "missed" }, { provider: "ringing", crm: "ringing" }, { provider: "initiated", crm: "dialing" },
  { provider: "in-progress", crm: "answered" }, { provider: "voicemail", crm: "voicemail" },
];

const key = (value: unknown) => String(value ?? "").trim().toLowerCase();
// "Answered" (the old screen's display words) becomes "answered"; spaces and underscores become "-".
const crmStatusFrom = (value: unknown): CrmCallStatus | null => {
  const text = key(value).replace(/[\s_]+/g, "-");
  return isCrmStatus(text) ? text : null;
};

export function normalizeStatusMappings(raw: unknown): StatusMapping[] {
  if (raw === undefined || raw === null) return DEFAULT_CALL_STATUS_MAPPINGS.map((row) => ({ ...row }));
  const rows: unknown[] = Array.isArray(raw)
    ? raw
    : typeof raw === "object"
      ? Object.entries(raw as Record<string, unknown>).map(([provider, crm]) => ({ provider, crm }))
      : [];
  const seen = new Set<string>();
  const result: StatusMapping[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const provider = key((row as Record<string, unknown>).provider);
    const crm = crmStatusFrom((row as Record<string, unknown>).crm);
    if (!provider || !crm || seen.has(provider)) continue;
    seen.add(provider);
    result.push({ provider, crm });
  }
  return result;
}

// The workspace's mapping first; a value that already is a CRM status passes through.
export function mapProviderStatus(raw: unknown, mappings: StatusMapping[]): CrmCallStatus | null {
  const word = key(raw);
  if (!word) return null;
  return mappings.find((row) => row.provider === word)?.crm ?? crmStatusFrom(word);
}

export type UserAgentMapping = { userId: string; phoneNumber: string; agentId: string };

export function normalizeUserAgentMappings(raw: unknown): UserAgentMapping[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: UserAgentMapping[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") continue;
    const record = row as Record<string, unknown>;
    const userId = String(record.userId ?? "").trim();
    if (!userId || seen.has(userId)) continue;
    seen.add(userId);
    result.push({
      userId,
      phoneNumber: String(record.phoneNumber ?? "").trim(),
      agentId: String(record.agentId ?? record.extension ?? "").trim(),
    });
  }
  return result;
}

export const CALL_UPDATE_FIELDS = [
  "crmCallId", "providerCallId", "direction", "from", "to", "status", "duration", "ringTime", "recordingUrl", "agentId", "startedAt", "endedAt",
] as const;
export type CallUpdateField = (typeof CALL_UPDATE_FIELDS)[number];
export type CallUpdateFieldMap = Record<CallUpdateField, string>;

export const DEFAULT_CALL_UPDATE_FIELD_MAP: CallUpdateFieldMap = {
  crmCallId: "crmCallId",
  providerCallId: "callId",
  direction: "direction",
  from: "from",
  to: "to",
  status: "status",
  duration: "duration",
  ringTime: "ringTime",
  recordingUrl: "recordingUrl",
  agentId: "agentId",
  startedAt: "startedAt",
  endedAt: "endedAt",
};

export const CALL_UPDATE_FIELD_LABELS: Record<CallUpdateField, string> = {
  crmCallId: "CRM call id (echoed back)",
  providerCallId: "Provider call id",
  direction: "Direction",
  from: "From number",
  to: "To number",
  status: "Status",
  duration: "Duration (seconds or HH:MM:SS)",
  ringTime: "Ring time (seconds or HH:MM:SS)",
  recordingUrl: "Recording URL",
  agentId: "Agent id / extension",
  startedAt: "Started at",
  endedAt: "Ended at",
};

export function normalizeCallUpdateFieldMap(raw: unknown): CallUpdateFieldMap {
  const result: CallUpdateFieldMap = { ...DEFAULT_CALL_UPDATE_FIELD_MAP };
  if (!raw || typeof raw !== "object") return result;
  for (const field of CALL_UPDATE_FIELDS) {
    const value = String((raw as Record<string, unknown>)[field] ?? "").trim();
    if (value) result[field] = value.slice(0, 100);
  }
  return result;
}

export type TeamTelephony = { teamId: string; callerId: string; inboundNumber: string; agentPanelUrl: string };

export function normalizeTeamTelephony(raw: unknown): TeamTelephony[] {
  if (!Array.isArray(raw)) return [];
  const result: TeamTelephony[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") continue;
    const record = row as Record<string, unknown>;
    const teamId = String(record.teamId ?? "").trim();
    if (!teamId) continue;
    result.push({
      teamId,
      callerId: String(record.callerId ?? "").trim(),
      inboundNumber: String(record.inboundNumber ?? "").trim(),
      agentPanelUrl: String(record.agentPanelUrl ?? "").trim(),
    });
  }
  return result;
}

export const TELEPHONY_REQUEST_TYPES = ["JSON", "FORM", "QUERY"] as const;
export type TelephonyRequestType = (typeof TELEPHONY_REQUEST_TYPES)[number];

export function telephonyRequestType(raw: unknown): TelephonyRequestType {
  const value = String(raw ?? "").trim().toUpperCase();
  if (value === "FORM" || value === "URLENCODED") return "FORM";
  if (value === "QUERY") return "QUERY";
  return "JSON";
}

// G5 Q4: saved header values are write-only. The settings API returns each saved value as this
// marker (with `configured: true`), and a row sent back with exactly this value means "keep the
// saved value" for the header named `savedKey` (or `key`). It is never a real header value.
export const TELEPHONY_SECRET_KEPT = "********";
export type TelephonyHeaderRow = { key: string; value: string; savedKey?: string };
