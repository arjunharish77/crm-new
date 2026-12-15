// The phone system settings screen's draft: what the form holds, how it is read from the server
// response, and what is sent back. Pure and client-safe, so it is unit-tested without a browser.
import {
  normalizeCallUpdateFieldMap, normalizeStatusMappings, normalizeTeamTelephony, normalizeUserAgentMappings, telephonyProviderKind, telephonyRequestType, TELEPHONY_SECRET_KEPT,
  type CallUpdateFieldMap, type StatusMapping, type TeamTelephony, type TelephonyHeaderRow, type TelephonyProviderKind, type UserAgentMapping,
} from "@/lib/telephony-config";
import { panelErrors, popupUrlError, teamRowErrors } from "./panel-teams-helpers";

// A saved header's value never reaches the browser (G5 Q4): it is held as TELEPHONY_SECRET_KEPT
// with savedKey = the name it was saved under, and sent back like that to keep it.
export type HeaderRow = TelephonyHeaderRow;

export type TelephonyDraft = {
  providerKind: TelephonyProviderKind | null;
  customProviderName: string;
  isActive: boolean;
  plivoAuthId: string;
  plivoAuthToken: string;
  hasPlivoAuthToken: boolean;
  plivoRecordingEnabled: boolean;
  plivoDefaultCountryCode: string;
  plivoRingTimeoutSeconds: string;
  plivoUnavailableMessage: string;
  phoneFormat: string;
  agentPhoneFormat: string;
  inboundNumber: string;
  outboundCallerId: string;
  defaultAgentNumber: string;
  clickToCallUrl: string;
  clickToCallMethod: string;
  clickToCallRequestType: string;
  clickToCallResponseKeyword: string;
  clickToCallResponseCallIdPath: string;
  clickToCallTemplate: string;
  clickToCallHeaders: HeaderRow[];
  connectorApiKey: string;
  hasConnectorApiKey: boolean;
  callDispositionEnabled: boolean;
  callDispositionUrl: string;
  callDispositionMethod: string;
  callDispositionRequestType: string;
  callDispositionTemplate: string;
  callDispositionHeaders: HeaderRow[];
  callUpdateFieldMap: CallUpdateFieldMap;
  callStatusMappings: StatusMapping[];
  userAgentMappings: UserAgentMapping[];
  // The Agent panel tab's switch. Never sent: the server reads "panel on" as "has a URL", so a
  // switched-off panel is sent with an empty agentPanelUrl (draftToPayload). Kept in the draft so
  // Save can refuse "on, with no URL" and turning it back on restores the address.
  agentPanelEnabled: boolean;
  agentPanelUrl: string;
  agentPanelTitle: string;
  agentPanelWidth: string;
  agentPanelHeight: string;
  agentPanelPermissions: string;
  agentPopupUrl: string;
  enableAgentPopup: boolean;
  hideAgentPopupClose: boolean;
  useExternalAgentPopupUrl: boolean;
  enableTeamAssignment: boolean;
  teamTelephony: TeamTelephony[];
  callingQuietHours: { enabled: boolean; start: string; end: string };
  recordingRetentionDays: string;
  defaultCallQueueTeamId: string;
  // Display only: the server owns these and they are never sent back. The signing secret itself is
  // never in the draft: only whether one exists and when it last changed.
  hasWebhookSecret: boolean;
  webhookSecretChangedAt: string | null;
  hasPreviousWebhookSecret: boolean;
  previousWebhookSecretExpiresAt: string | null;
  callUpdateUrl: string | null;
  routingLookupUrl: string | null;
};

export type TelephonyServerResponse = { config?: Record<string, unknown>; isActive?: boolean; callUpdateUrl?: string | null; routingLookupUrl?: string | null };

export const DEFAULT_CLICK_TO_CALL_TEMPLATE = '{"agent":"{{agent.phone.national}}","customer":"{{lead.phone.national}}","callId":"{{call.id}}"}';
// Same as the server's built-in outcome body, so a pre-filled field sends what an empty one would.
export const DEFAULT_DISPOSITION_TEMPLATE = '{"callId":"{{call.providerId}}","disposition":"{{disposition.name}}","notes":"{{disposition.notes}}","reference":"{{call.id}}"}';

const text = (value: unknown, fallback = "") => (value === undefined || value === null ? fallback : String(value));
// Any saved value is held as the kept marker, never as text: even if an older server answer carried
// a real value it can't show up in the form, and Save still keeps it.
const headerRows = (raw: unknown): HeaderRow[] =>
  Array.isArray(raw)
    ? raw.filter((row) => row && typeof row === "object").map((row) => {
        const record = row as Record<string, unknown>;
        const key = text(record.key);
        const kept = record.configured === true || (typeof record.value === "string" && record.value !== "");
        return kept ? { key, value: TELEPHONY_SECRET_KEPT, savedKey: key } : { key, value: "" };
      })
    : [];
const secretState = (raw: unknown) => (raw && typeof raw === "object" ? raw as { configured?: unknown; lastChangedAt?: unknown } : {});

export function draftFromServer(response: TelephonyServerResponse): TelephonyDraft {
  const config = response?.config ?? {};
  const providerKind = telephonyProviderKind(config.provider);
  const legacyName = String(config.provider ?? "").trim();
  const quiet = (config.callingQuietHours ?? {}) as Record<string, unknown>;
  const retention = config.recordingRetentionDays;
  return {
    providerKind,
    // An old free-text provider ("exotel") is the custom connector's name.
    customProviderName: text(config.customProviderName, providerKind === "custom" && legacyName.toLowerCase() !== "custom" ? legacyName : ""),
    isActive: Boolean(response?.isActive),
    plivoAuthId: text(config.plivoAuthId),
    plivoAuthToken: "",
    hasPlivoAuthToken: Boolean(config.hasPlivoAuthToken),
    plivoRecordingEnabled: Boolean(config.plivoRecordingEnabled),
    plivoDefaultCountryCode: text(config.plivoDefaultCountryCode, "91"),
    plivoRingTimeoutSeconds: text(config.plivoRingTimeoutSeconds, "30"),
    plivoUnavailableMessage: text(config.plivoUnavailableMessage),
    phoneFormat: text(config.phoneFormat, "DASHED"),
    agentPhoneFormat: text(config.agentPhoneFormat, "E164"),
    inboundNumber: text(config.inboundNumber),
    outboundCallerId: text(config.outboundCallerId),
    defaultAgentNumber: text(config.defaultAgentNumber),
    clickToCallUrl: text(config.clickToCallUrl),
    clickToCallMethod: text(config.clickToCallMethod, "POST").toUpperCase() === "GET" ? "GET" : "POST",
    clickToCallRequestType: telephonyRequestType(config.clickToCallRequestType),
    clickToCallResponseKeyword: text(config.clickToCallResponseKeyword, "success"),
    clickToCallResponseCallIdPath: text(config.clickToCallResponseCallIdPath),
    clickToCallTemplate: text(config.clickToCallTemplate, DEFAULT_CLICK_TO_CALL_TEMPLATE),
    clickToCallHeaders: headerRows(config.clickToCallHeaders),
    connectorApiKey: "",
    hasConnectorApiKey: Boolean(config.hasConnectorApiKey),
    callDispositionEnabled: Boolean(config.callDispositionEnabled),
    callDispositionUrl: text(config.callDispositionUrl),
    callDispositionMethod: text(config.callDispositionMethod, "POST").toUpperCase() === "GET" ? "GET" : "POST",
    callDispositionRequestType: telephonyRequestType(config.callDispositionRequestType),
    callDispositionTemplate: text(config.callDispositionTemplate, DEFAULT_DISPOSITION_TEMPLATE),
    callDispositionHeaders: headerRows(config.callDispositionHeaders),
    callUpdateFieldMap: normalizeCallUpdateFieldMap(config.callUpdateFieldMap),
    callStatusMappings: normalizeStatusMappings(config.callStatusMappings),
    userAgentMappings: normalizeUserAgentMappings(config.userAgentMappings),
    // On when an address is saved, unless the API switched it off (guide §8).
    agentPanelEnabled: Boolean(text(config.agentPanelUrl).trim()) && config.agentPanelEnabled !== false,
    agentPanelUrl: text(config.agentPanelUrl),
    agentPanelTitle: text(config.agentPanelTitle, "Phone"),
    agentPanelWidth: text(config.agentPanelWidth, "420"),
    agentPanelHeight: text(config.agentPanelHeight, "620"),
    agentPanelPermissions: text(config.agentPanelPermissions, "microphone; autoplay"),
    agentPopupUrl: text(config.agentPopupUrl),
    enableAgentPopup: Boolean(config.enableAgentPopup ?? true),
    hideAgentPopupClose: Boolean(config.hideAgentPopupClose ?? false),
    useExternalAgentPopupUrl: Boolean(config.useExternalAgentPopupUrl ?? false),
    enableTeamAssignment: Boolean(config.enableTeamAssignment ?? false),
    teamTelephony: normalizeTeamTelephony(config.teamTelephony),
    callingQuietHours: { enabled: quiet.enabled === undefined ? true : Boolean(quiet.enabled), start: text(quiet.start, "21:00"), end: text(quiet.end, "09:00") },
    recordingRetentionDays: retention === undefined || retention === null ? "" : String(retention),
    defaultCallQueueTeamId: text(config.defaultCallQueueTeamId),
    hasWebhookSecret: secretState(config.webhookSecret).configured === true,
    webhookSecretChangedAt: typeof secretState(config.webhookSecret).lastChangedAt === "string" ? String(secretState(config.webhookSecret).lastChangedAt) : null,
    hasPreviousWebhookSecret: secretState(config.previousWebhookSecret).configured === true,
    previousWebhookSecretExpiresAt: config.previousWebhookSecretExpiresAt ? String(config.previousWebhookSecretExpiresAt) : null,
    callUpdateUrl: response?.callUpdateUrl ?? null,
    routingLookupUrl: response?.routingLookupUrl ?? null,
  };
}

const isBlankMapping = (row: UserAgentMapping) => !row.userId.trim() && !row.phoneNumber.trim() && !row.agentId.trim();

// Fields the server owns or only shows, plus the screen-only panel switch: sending them back would
// be ignored at best.
const NEVER_SENT = ["hasWebhookSecret", "webhookSecretChangedAt", "hasPreviousWebhookSecret", "previousWebhookSecretExpiresAt", "hasPlivoAuthToken", "hasConnectorApiKey", "callUpdateUrl", "routingLookupUrl", "providerKind", "customProviderName", "agentPanelEnabled"] as const;

export function draftToPayload(draft: TelephonyDraft): Record<string, unknown> {
  const rest: Record<string, unknown> = { ...draft };
  for (const key of NEVER_SENT) delete rest[key];
  return {
    ...rest,
    provider: draft.providerKind ?? "",
    // The server reads an empty panel address as "panel off".
    agentPanelUrl: draft.agentPanelEnabled ? draft.agentPanelUrl : "",
    ...(draft.providerKind === "custom" ? { customProviderName: draft.customProviderName.trim() } : {}),
    // A blank row is just an "Add agent" click; a half-filled one goes to the server, which says what is missing.
    userAgentMappings: draft.userAgentMappings.filter((row) => !isBlankMapping(row)).map((row) => ({ userId: row.userId.trim(), phoneNumber: row.phoneNumber.trim(), agentId: row.agentId.trim() })),
    clickToCallHeaders: headersPayload(draft.clickToCallHeaders),
    callDispositionHeaders: headersPayload(draft.callDispositionHeaders),
  };
}

// A kept row goes back as the marker plus the name it was saved under (so a renamed row keeps its
// value); a typed row goes back as typed. Blank rows are dropped.
function headersPayload(rows: HeaderRow[]): HeaderRow[] {
  return rows
    .filter((row) => row.key.trim() || row.value.trim())
    .map((row) => (row.value === TELEPHONY_SECRET_KEPT && row.savedKey ? { key: row.key, value: row.value, savedKey: row.savedKey } : { key: row.key, value: row.value }));
}

const lastTen = (value: string) => value.replace(/\D/g, "").slice(-10);

// Problems the screen can see without the server. Phone numbers are checked by the server,
// which knows the workspace's country.
export function validateTelephonyDraft(draft: TelephonyDraft): string[] {
  const problems: string[] = [];
  if (draft.isActive && !draft.providerKind) problems.push("Choose Plivo or Custom (HTTP) connector before turning the phone system on.");
  if (draft.providerKind === "plivo" && draft.isActive) {
    if (!draft.plivoAuthId.trim() || (!draft.plivoAuthToken.trim() && !draft.hasPlivoAuthToken)) problems.push("Enter the Plivo Auth ID and Auth Token before turning Plivo on.");
    if (!draft.defaultAgentNumber.trim()) problems.push("Enter the default agent phone before turning Plivo on.");
    if (!draft.outboundCallerId.trim() && !draft.inboundNumber.trim()) problems.push("Enter your Plivo number (caller ID or inbound number) before turning Plivo on.");
    if (draft.defaultAgentNumber.trim() && [draft.inboundNumber, draft.outboundCallerId].some((number) => number.trim() && lastTen(number) === lastTen(draft.defaultAgentNumber))) {
      problems.push("The default agent phone must differ from the Plivo number, or calls would loop.");
    }
  }
  const seen = new Map<string, number>();
  draft.userAgentMappings.forEach((row, index) => {
    if (isBlankMapping(row)) return;
    if (!row.userId.trim()) { problems.push(`Agent row ${index + 1}: choose a user.`); return; }
    const first = seen.get(row.userId);
    if (first !== undefined) problems.push(`Agent rows ${first + 1} and ${index + 1} use the same user.`);
    else seen.set(row.userId, index);
  });
  problems.push(...panelPopupTeamProblems(draft));
  for (const [label, rows] of [["Click-to-call", draft.clickToCallHeaders], ["Outcome", draft.callDispositionHeaders]] as const) {
    rows.forEach((row, index) => {
      if (row.value === TELEPHONY_SECRET_KEPT && !row.savedKey) problems.push(`${label} header, row ${index + 1}: ${TELEPHONY_SECRET_KEPT} can't be used as a value. Type the real value.`);
    });
  }
  return problems;
}

// The checks the Agent panel & popup and Teams tabs show inline. The server applies them whatever
// the switches say, so Save is blocked on them too.
function panelPopupTeamProblems(draft: TelephonyDraft): string[] {
  const problems: string[] = [];
  const panel = panelErrors(draft, true);
  // The address is sent only while the switch is on, so it is only checked then; on with no
  // address would save an off panel while the switch shows on.
  if (draft.agentPanelEnabled && !draft.agentPanelUrl.trim()) problems.push(PANEL_URL_MISSING_PROBLEM);
  else if (draft.agentPanelEnabled && panel.url) problems.push(`Agent panel URL: ${panel.url}`);
  const size = panel.width ?? panel.height;
  if (size) problems.push(`Agent panel: ${size}`);
  const popup = popupUrlError(draft.agentPopupUrl, true);
  if (popup) problems.push(`Incoming call popup address: ${popup}`);
  teamRowErrors(draft.teamTelephony, draft.inboundNumber).forEach((row, index) => {
    for (const message of new Set(Object.values(row).filter((value): value is string => Boolean(value)))) problems.push(`Teams, row ${index + 1}: ${message}`);
  });
  return problems;
}

export const PANEL_URL_MISSING_PROBLEM = "Agent panel: enter the Panel URL, or turn the panel off.";

export type PhoneSystemTabId = "numbers" | "call-updates" | "panel-popup" | "teams" | "compliance" | "test";
export type PhoneSystemTab = { id: PhoneSystemTabId; label: string; customOnly?: boolean };

export const PHONE_SYSTEM_TABS: PhoneSystemTab[] = [
  { id: "numbers", label: "Numbers & agents" },
  { id: "call-updates", label: "Call updates", customOnly: true },
  { id: "panel-popup", label: "Agent panel & popup" },
  { id: "teams", label: "Teams" },
  { id: "compliance", label: "Compliance & queues" },
  { id: "test", label: "Test" },
];

// No provider chosen yet: nothing to set up, so no tabs.
export function phoneSystemTabs(kind: TelephonyProviderKind | null): PhoneSystemTab[] {
  if (!kind) return [];
  return PHONE_SYSTEM_TABS.filter((tab) => !tab.customOnly || kind === "custom");
}

export type DraftPatch = (patch: Partial<TelephonyDraft>) => void;

export function isDraftDirty(saved: TelephonyDraft, draft: TelephonyDraft): boolean {
  return JSON.stringify(draftToPayload(saved)) !== JSON.stringify(draftToPayload(draft)) || draft.plivoAuthToken !== "" || draft.connectorApiKey !== "";
}

