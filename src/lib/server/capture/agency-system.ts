import { applyMatching, flatFields } from "@/lib/capture/sources";
import { agencyExternalId, keep, processNow } from "@/lib/server/capture/intake";
import { sourceOptions, targetsFor, type SourceRow } from "@/lib/server/capture/sources";
import { queryOne } from "@/lib/db/query";
import { answerFor } from "@/lib/capture/settings";
import { captureStatus, leadBody } from "@/lib/server/capture/answer";
import { loadCaptureSettings } from "@/lib/server/capture/settings";
import type { LeadCapture } from "@/lib/server/capture/capture";

// A lead posted by an agency's own system, and what it is told. Never anything about the lead but what became of this
// push: an agency isn't a user of the CRM.

const KEY_FIELDS = new Set(["key", "api_key", "apikey", "x-capture-key"]);
/** The fields and the key. Null when it can't be read, or when it is a list: one request is one lead. */
export function agencyBody(text: string, headers: Headers): { key: string; values: Record<string, string> } | null {
  let sent: unknown;
  if ((headers.get("content-type") ?? "").includes("application/x-www-form-urlencoded")) {
    const fields: Record<string, string> = {};
    for (const [name, value] of new URLSearchParams(text)) fields[name] = name in fields ? `${fields[name]}, ${value}` : value;
    sent = fields;
  } else { try { sent = JSON.parse(text); } catch { return null; } }
  if (!sent || typeof sent !== "object" || Array.isArray(sent)) return null;
  const own = Object.entries(sent as Record<string, unknown>), inBody = own.find(([name]) => KEY_FIELDS.has(name.toLowerCase()))?.[1];
  const bearer = /^Bearer\s+(\S+)$/i.exec(headers.get("authorization") ?? "")?.[1];
  // The key is taken out before anything is kept.
  const values = flatFields(Object.fromEntries(own.filter(([name]) => !KEY_FIELDS.has(name.toLowerCase()))));
  return { key: bearer ?? headers.get("x-capture-key")?.trim() ?? (typeof inBody === "string" ? inBody.trim() : ""), values };
}

type Answer = { status: number; body: { result: "CREATED" | "UPDATED" | "EXISTS" | "REFUSED" | "RECEIVED"; message: string; reference: string } };
export async function agencyAnswer(source: SourceRow, values: Record<string, string>): Promise<Answer> {
  const options = await sourceOptions(source.tenantId), { externalId } = applyMatching(values, source.settings, targetsFor(source.settings, options));
  const kept = await keep(source, { values, externalId: agencyExternalId(externalId, values) }), reference = kept.id;
  if (!kept.repeat) {
    const done = await processNow(source.tenantId, kept.id);
    if (done.state === "REFUSED") return { status: 422, body: { result: "REFUSED", message: done.reason, reference } };
    if (done.state !== "DONE") return { status: 202, body: { result: "RECEIVED", message: "Received. It will be added shortly.", reference } };
  }
  const event = await queryOne<{ status: string; leadResult: LeadCapture["result"] | null }>(`select status, "leadResult" from "CaptureEvent" where "tenantId" = $1 and id = $2`, [source.tenantId, kept.id]);
  if (event?.status !== "DONE" || !event.leadResult) return { status: 202, body: { result: "RECEIVED", message: "Received. It will be added shortly.", reference } };
  // The same request once more: the answer of the first time.
  const settings = await loadCaptureSettings(source.tenantId), answer = source.settings.answer ?? answerFor(settings, null);
  const body = leadBody({ result: event.leadResult, leadId: "", fields: [], matchedBy: null, ownerId: null, lead: null }, { ...settings, answer, answers: {} }, { connection: null, mayRead: false });
  return { status: kept.repeat && event.leadResult === "CREATED" ? 200 : captureStatus(body), body: { result: body.capture!.result, message: body.capture!.message, reference } };
}
