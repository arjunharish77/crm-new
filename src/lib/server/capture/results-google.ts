import { googleEmail, googlePhone, googleVerdict, type Verdict } from "@/lib/capture/results";
import { keysOf, type Connection, type GoogleKeys } from "@/lib/server/capture/connections";
import { accessToken, askGoogle, GoogleRefused, search } from "@/lib/server/capture/google-ads";
import { scramble, type Outcome, type Ready, type Sent, type Who } from "@/lib/server/capture/results-meta";
import { SourceError } from "@/lib/server/capture/sources";

// Results to Google Ads: the Data Manager API v1. Read 31 Dec 2026:
//   https://developers.google.com/ads/blog/posts/2026/05/changes-to-offline-click-conversion and
//   https://developers.google.com/google-ads/api/docs/deprecations  the old way (ConversionUploadService,
//     UploadClickConversions) is closed since 15 June 2026 for everybody who didn't use it before, so it isn't used here
//   https://developers.google.com/data-manager/api/reference/rest/v1/events/ingest  the message, up to 2,000 results;
//     one bad one refuses the whole message; transactionId counts a result once; consent; validateOnly
//   https://developers.google.com/data-manager/api/devguides/concepts/formatting  email and phone before SHA-256
//   https://developers.google.com/data-manager/api/devguides/diagnostics  what became of a message is asked later
//   https://support.google.com/google-ads/answer/7012522  a click counts for at most 90 days
// It needs the "datamanager" right on the refresh token and the API switched on in the Google Cloud project; no developer
// token. Conversion actions (type UPLOAD_CLICKS) are listed with the Google Ads API v26.
const API = "https://datamanager.googleapis.com/v1";

type Json = Record<string, any>;
const parse = (text: string): Json | null => { try { return JSON.parse(text); } catch { return null; } };

export function googlePerson(who: Who): Record<string, unknown> | null {
  if (who.kind === "NUMBER") return null;
  if (who.kind === "CLICK") return { adIdentifiers: { gclid: who.clickId } };
  const email = googleEmail(who.email), phone = googlePhone(who.phone);
  return email || phone ? { userData: { userIdentifiers: [...(email ? [{ emailAddress: scramble(email) }] : []), ...(phone ? [{ phoneNumber: scramble(phone) }] : [])] } } : null;
}
export type GoogleOptions = { accountId: string; currency: string; /** The admin confirmed that these people agreed. */ agreed: boolean };
export const googleMessage = (managerId: string, actionId: string, items: Ready[], options: GoogleOptions, validateOnly = false) => ({
  destinations: [{ operatingAccount: { accountType: "GOOGLE_ADS", accountId: options.accountId }, loginAccount: { accountType: "GOOGLE_ADS", accountId: managerId }, productDestinationId: actionId }],
  events: items.map((item) => ({ eventTimestamp: item.happenedAt.toISOString(), eventSource: "OTHER", transactionId: item.id, ...googlePerson(item.who), ...(item.value !== null ? { conversionValue: item.value, currency: options.currency } : {}) })),
  ...(options.agreed ? { consent: { adUserData: "CONSENT_GRANTED" } } : {}),
  encoding: "HEX", validateOnly,
});

const post = (token: string, body: unknown) => askGoogle(`${API}/events:ingest`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }, { timeoutMs: 30_000, maxResponseBytes: 2 * 1024 * 1024 });

/** Google's code words in a refusal, and which results of the message they are about. */
export function readRefusal(status: number, text: string): { all: Verdict | null; one: Map<number, Verdict> } {
  const error = (parse(text)?.error ?? {}) as Json, one = new Map<number, Verdict>();
  let all: Verdict | null = null;
  for (const detail of Array.isArray(error.details) ? error.details : []) {
    if (typeof detail?.reason === "string") all ??= googleVerdict(detail.reason);
    for (const item of Array.isArray(detail?.fieldViolations) ? detail.fieldViolations : []) {
      const verdict = googleVerdict(String(item?.reason ?? "")), at = /events\[(\d+)\]/.exec(String(item?.field ?? ""));
      if (at) one.set(Number(at[1]), verdict ?? { kind: "refused", words: "Google didn't take this result." });
      else if (verdict) all ??= verdict;
    }
  }
  if (!all && !one.size) {
    if (status === 403) all = googleVerdict("PERMISSION_DENIED");
    else if (status === 429) all = googleVerdict("RESOURCE_EXHAUSTED");
    else if (status === 401 || status === 404 || status >= 500) all = googleVerdict("INTERNAL_ERROR");
  }
  return { all, one };
}
const about = (error: unknown): Outcome => (error instanceof GoogleRefused ? { kind: error.keysAreOver ? "keys" : "later", words: error.words } : { kind: "later", words: "Google couldn't be reached." });

/** Sends them, one message for each conversion action. Google says only later what became of a message: see `googleAnswer`. */
export async function sendToGoogle(connection: Connection, items: Ready[], options: GoogleOptions & { until: number }): Promise<Sent> {
  const outcomes = new Map<string, Outcome>(), requests: Sent["requests"] = [];
  const give = (list: Ready[], outcome: Outcome) => { for (const item of list) outcomes.set(item.id, outcome); };
  let token: string;
  try { token = await accessToken(connection.config.clientId!, keysOf<GoogleKeys>(connection)); } catch (error) { give(items, about(error)); return { outcomes, requests }; }
  const groups = new Map<string, Ready[]>();
  // Clicks apart from emails and phones: an ad account that may not get those still gets its clicks.
  for (const item of items) { const key = `${item.actionId ?? ""}|${item.who.kind}`; groups.set(key, [...(groups.get(key) ?? []), item]); }
  for (const [key, group] of groups) {
    const actionId = key.split("|")[0];
    let stop: Outcome | null = null;
    const go = async (list: Ready[]): Promise<void> => {
      if (!list.length) return;
      if (stop) return give(list, stop);
      if (Date.now() > options.until) return give(list, { kind: "held", words: "" });
      let response: Awaited<ReturnType<typeof post>>;
      try { response = await post(token, googleMessage(connection.config.managerId!, actionId, list, options)); } catch (error) { stop = about(error); return give(list, stop); }
      if (response.ok) {
        const requestId = parse(response.text)?.requestId;
        if (typeof requestId === "string" && requestId.length <= 200) requests.push({ id: requestId, ids: list.map((item) => item.id) });
        return give(list, { kind: "sent", words: "" });
      }
      const { all, one } = readRefusal(response.status, response.text), general = [...one.values()].find((verdict) => verdict.kind === "plan" || verdict.kind === "later") ?? (one.size || all?.kind === "refused" || all?.kind === "sent" ? null : all);
      if (general) { stop = general; return give(list, general); }
      if ([...one.keys()].some((at) => at < list.length)) {
        list.forEach((item, at) => { if (one.has(at)) outcomes.set(item.id, one.get(at)!); });
        return go(list.filter((_, at) => !one.has(at)));
      }
      if (list.length === 1) return give(list, all ?? { kind: "refused", words: "Google didn't take this result." });
      const middle = Math.ceil(list.length / 2);
      await go(list.slice(0, middle));
      await go(list.slice(middle));
    };
    await go(group);
  }
  return { outcomes, requests };
}

/** What became of a message. Null: Google is still at it. `every`: the reason holds for all of it. */
export async function googleAnswer(token: string, requestId: string): Promise<{ every: Verdict | null; one: Map<number, Verdict> } | null> {
  const response = await askGoogle(`${API}/requestStatus:retrieve?${new URLSearchParams({ requestId })}`, { method: "GET", headers: { Authorization: `Bearer ${token}` } }, { timeoutMs: 15_000, maxResponseBytes: 8 * 1024 * 1024 });
  if (!response.ok) return null;
  const all = (parse(response.text)?.requestStatusPerDestination ?? []) as Json[], one = new Map<number, Verdict>();
  if (!Array.isArray(all) || !all.length || all.some((item) => !["SUCCESS", "FAILED", "PARTIAL_SUCCESS"].includes(item.requestStatus))) return null;
  let every: Verdict | null = null;
  for (const item of all) for (const count of Array.isArray(item.errorInfo?.errorCounts) ? item.errorInfo.errorCounts : []) {
    const verdict = googleVerdict(String(count?.reason ?? "")) ?? { kind: "refused" as const, words: "Google didn't count this result." };
    if (Array.isArray(count?.recordIndices) && count.recordIndices.length) for (const at of count.recordIndices) one.set(Number(at), verdict);
    else if (item.requestStatus === "FAILED") every ??= verdict;
  }
  return { every, one };
}
export const googleToken = (connection: Connection) => accessToken(connection.config.clientId!, keysOf<GoogleKeys>(connection));

/** The conversion actions that take results from outside. */
export async function actionsOf(connection: Connection, accountId: string): Promise<Array<{ id: string; name: string }>> {
  const keys = keysOf<GoogleKeys>(connection);
  try {
    const rows = await search(await googleToken(connection), keys, connection.config.managerId!, accountId.replace(/\D/g, ""), "SELECT conversion_action.id, conversion_action.name FROM conversion_action WHERE conversion_action.type = 'UPLOAD_CLICKS' AND conversion_action.status = 'ENABLED' ORDER BY conversion_action.name");
    return rows.map((item) => ({ id: String(item.conversionAction?.id ?? ""), name: String(item.conversionAction?.name ?? "").slice(0, 200) })).filter((item) => /^\d{1,30}$/.test(item.id)).slice(0, 200);
  } catch (error) { throw new SourceError(error instanceof GoogleRefused ? error.words : "Google couldn't be reached. Try again in a few minutes."); }
}

/** Has Google look at an invented result without keeping it. */
export async function checkGoogle(connection: Connection, actionId: string, options: GoogleOptions): Promise<void> {
  const item: Ready = { id: `check-${Date.now()}`, eventName: "Check", happenedAt: new Date(Date.now() - 60_000), value: null, actionId, who: { kind: "PERSON", email: "test@example.com", phone: null } };
  let response: Awaited<ReturnType<typeof post>>;
  try { response = await post(await googleToken(connection), googleMessage(connection.config.managerId!, actionId, [item], options, true)); }
  catch (error) { throw new SourceError(error instanceof GoogleRefused ? error.words : "Google couldn't be reached. Try again in a few minutes."); }
  if (response.ok) return;
  const { all, one } = readRefusal(response.status, response.text), said = all ?? one.values().next().value;
  throw new SourceError(said?.words || "Google didn't take the check. Look at the ad account and the conversion action.");
}
