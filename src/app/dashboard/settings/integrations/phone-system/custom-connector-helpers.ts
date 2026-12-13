// Pure logic behind the custom connector editors: header masking, request-type rules, token insertion
// and the call-update field and status mapping edits. Client-safe and unit-tested without a browser.
import {
  CALL_UPDATE_FIELDS, CRM_CALL_STATUSES, DEFAULT_CALL_STATUS_MAPPINGS, DEFAULT_CALL_UPDATE_FIELD_MAP,
  type CallUpdateField, type CallUpdateFieldMap, type CrmCallStatus, type StatusMapping,
} from "@/lib/telephony-config";
import type { SamplePayloadData } from "@/components/common/sample-payload";
import type { HeaderRow } from "./telephony-draft";

export const HEADER_MASK = "••••••••";

// A header row is "kept" while its name and value are exactly what was last saved: the screen then
// shows a mask instead of the value, and the unchanged value goes back on save.
export function isHeaderKept(row: HeaderRow, baseline: HeaderRow[]): boolean {
  return row.value !== "" && baseline.some((saved) => saved.key === row.key && saved.value === row.value);
}

export function maskedHeaderValue(row: HeaderRow, baseline: HeaderRow[]): string {
  return isHeaderKept(row, baseline) ? HEADER_MASK : row.value;
}

export const addHeaderRow = (rows: HeaderRow[]): HeaderRow[] => [...rows, { key: "", value: "" }];
export const removeHeaderRow = (rows: HeaderRow[], index: number): HeaderRow[] => rows.filter((_, i) => i !== index);
export const setHeaderKey = (rows: HeaderRow[], index: number, key: string): HeaderRow[] => rows.map((row, i) => (i === index ? { ...row, key } : row));
export const setHeaderValue = (rows: HeaderRow[], index: number, value: string): HeaderRow[] => rows.map((row, i) => (i === index ? { ...row, value } : row));

// "Replace" starts a new value for a kept row; Cancel puts the saved one back.
export function restoreHeaderValue(rows: HeaderRow[], index: number, baseline: HeaderRow[]): HeaderRow[] {
  const saved = baseline.find((entry) => entry.key === rows[index]?.key);
  return saved ? setHeaderValue(rows, index, saved.value) : rows;
}

export function canRestoreHeader(rows: HeaderRow[], index: number, baseline: HeaderRow[]): boolean {
  return rows[index] !== undefined && baseline.some((entry) => entry.key === rows[index].key);
}

export const REQUEST_METHODS = ["GET", "POST"] as const;
export const REQUEST_TYPE_LABELS = { JSON: "JSON body", FORM: "Form fields", QUERY: "Query string" } as const;

// A GET request has no body, so its fields can only go in the query string.
export function requestTypeLocked(method: string): boolean {
  return method.toUpperCase() === "GET";
}
export function effectiveRequestType(method: string, requestType: string): string {
  return requestTypeLocked(method) ? "QUERY" : requestType;
}
export function methodPatch(method: string, requestType: string): { method: string; requestType: string } {
  return { method, requestType: effectiveRequestType(method, requestType) };
}

export function insertAtCursor(text: string, token: string, start: number | null, end: number | null): { text: string; cursor: number } {
  const from = start === null ? text.length : Math.min(start, text.length);
  const to = end === null ? from : Math.min(Math.max(end, from), text.length);
  return { text: text.slice(0, from) + token + text.slice(to), cursor: from + token.length };
}

// The token help lists "{{lead.<field key>}} / ..." as a pattern; inserting it would be wrong.
export const isInsertableToken = (token: string) => !/[<>/ ]/.test(token);

export const DISPOSITION_TOKEN_ROWS = [
  { token: "{{disposition.name}}", description: "The outcome the rep chose", example: "Interested" },
  { token: "{{disposition.notes}}", description: "The rep's notes", example: "Call back after 5 pm" },
  { token: "{{disposition.nextAction}}", description: "Next action", example: "Send brochure" },
  { token: "{{disposition.callbackAt}}", description: "Callback time, ISO 8601", example: "2026-12-10T11:30:00.000Z" },
  { token: "{{disposition.interestLevel}}", description: "Interest level", example: "HIGH" },
  { token: "{{disposition.reasonLost}}", description: "Reason lost", example: "Too expensive" },
  { token: "{{disposition.id}}", description: "Outcome record id", example: "5c0e7a12-..." },
  { token: "{{call.providerId}}", description: "The dialler's own call id, read from its click-to-call answer", example: "MC-1001" },
  { token: "{{call.status}}", description: "Call status in the CRM", example: "completed" },
  { token: "{{call.direction}}", description: "Call direction", example: "outbound" },
  { token: "{{call.duration}}", description: "Call length in seconds", example: "95" },
];

// ---- Call updates: field mapping ----

export function setFieldName(map: CallUpdateFieldMap, field: CallUpdateField, value: string): CallUpdateFieldMap {
  return { ...map, [field]: value };
}

// A blank name means "use the default"; show what will be read.
export const effectiveFieldName = (map: CallUpdateFieldMap, field: CallUpdateField): string => map[field].trim() || DEFAULT_CALL_UPDATE_FIELD_MAP[field];

export function duplicateFieldNames(map: CallUpdateFieldMap): Set<CallUpdateField> {
  const seen = new Map<string, CallUpdateField>();
  const dupes = new Set<CallUpdateField>();
  for (const field of CALL_UPDATE_FIELDS) {
    const name = effectiveFieldName(map, field).toLowerCase();
    const first = seen.get(name);
    if (first) { dupes.add(first); dupes.add(field); } else seen.set(name, field);
  }
  return dupes;
}

export const resetFieldMap = (): CallUpdateFieldMap => ({ ...DEFAULT_CALL_UPDATE_FIELD_MAP });

// ---- Call updates: status mapping ----

export const addStatusMapping = (rows: StatusMapping[]): StatusMapping[] => [...rows, { provider: "", crm: "completed" }];
export const removeStatusMapping = (rows: StatusMapping[], index: number): StatusMapping[] => rows.filter((_, i) => i !== index);
export const setStatusWord = (rows: StatusMapping[], index: number, provider: string): StatusMapping[] => rows.map((row, i) => (i === index ? { ...row, provider } : row));
export const setStatusTarget = (rows: StatusMapping[], index: number, crm: CrmCallStatus): StatusMapping[] => rows.map((row, i) => (i === index ? { ...row, crm } : row));
export const resetStatusMappings = (): StatusMapping[] => DEFAULT_CALL_STATUS_MAPPINGS.map((row) => ({ ...row }));
export const isCrmCallStatus = (value: string): value is CrmCallStatus => (CRM_CALL_STATUSES as readonly string[]).includes(value);

// Words are matched without regard to case, so a second row with the same word never applies.
export function statusRowProblems(rows: StatusMapping[]): Map<number, string> {
  const problems = new Map<number, string>();
  const firstSeen = new Map<string, number>();
  rows.forEach((row, index) => {
    const word = row.provider.trim().toLowerCase();
    if (!word) return;
    const first = firstSeen.get(word);
    if (first === undefined) firstSeen.set(word, index);
    else problems.set(index, `Same word as row ${first + 1} (case is ignored), so this row is never used.`);
  });
  return problems;
}

// ---- Samples ----

export type SampleFromRoute = { id: string; title: string; method: "GET" | "POST"; contentType: string | null; body: string | null; url: string; curl: string };

export function samplePayloadData(sample: SampleFromRoute): SamplePayloadData {
  return { method: sample.method, url: sample.url, headers: sample.contentType ? { "Content-Type": sample.contentType } : {}, body: sample.body, curl: sample.curl };
}
