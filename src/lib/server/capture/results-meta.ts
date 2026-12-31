import { createHash } from "node:crypto";
import { metaEmail, metaPhone, type Verdict } from "@/lib/capture/results";
import { keysOf, type Connection, type MetaKeys } from "@/lib/server/capture/connections";
import { SourceError } from "@/lib/server/capture/sources";
import { call, MetaApiError, pages } from "@/lib/server/whatsapp/meta-client";
import { metaErrorCode } from "@/lib/whatsapp/rules";

// Results to Meta: the Conversions API for conversion leads, Graph API v26.0 (version pinned in meta-client.ts).
// Read 31 Dec 2026, under https://developers.facebook.com/docs/marketing-api/conversions-api :
//   /conversion-leads-integration/payload-specification  action_source "system_generated", event_source "crm",
//     lead_event_source, lead_id as a whole number that isn't scrambled (15 to 17 digits)
//   /using-the-api  up to 1,000 results a time, none older than 7 days: one bad one spoils the whole message;
//     test_event_code; a result that comes twice with the same event_id is counted once
//   /parameters/customer-information-parameters  how email and phone are written before SHA-256
// The token needs the dataset assigned to its system user; listing the datasets needs ads_read.

/** One result, ready to go. Email and phone are scrambled while the message is written, and kept nowhere. */
export type Ready = { id: string; eventName: string; happenedAt: Date; value: number | null; actionId: string | null; who: Who };
export type Who = { kind: "NUMBER"; number: string } | { kind: "CLICK"; clickId: string; clickedAt: Date } | { kind: "PERSON"; email: string | null; phone: string | null };
/** keys: the connection itself stopped working. held: there was no time left, it isn't counted as a try. */
export type Outcome = Verdict | { kind: "keys" | "held"; words: string };
export type Sent = { outcomes: Map<string, Outcome>; requests: Array<{ id: string; ids: string[] }> };

export const scramble = (value: string) => createHash("sha256").update(value).digest("hex");
/** Longer than JavaScript can count exactly, and Meta wants a number: written digit by digit. */
const wholeNumber = (digits: string): unknown => { const raw = (JSON as unknown as { rawJSON?: (text: string) => unknown }).rawJSON; return raw ? raw(digits) : digits; };

export function metaPerson(who: Who): Record<string, unknown> | null {
  if (who.kind === "NUMBER") return /^[1-9]\d{4,24}$/.test(who.number) ? { lead_id: wholeNumber(who.number) } : null;
  if (who.kind === "CLICK") return { fbc: `fb.1.${who.clickedAt.getTime()}.${who.clickId}` };
  const email = metaEmail(who.email), phone = metaPhone(who.phone);
  return email || phone ? { ...(email ? { em: [scramble(email)] } : {}), ...(phone ? { ph: [scramble(phone)] } : {}) } : null;
}
export const metaResult = (item: Ready, currency: string) => ({
  event_name: item.eventName, event_time: Math.floor(item.happenedAt.getTime() / 1000), event_id: item.id, action_source: "system_generated",
  user_data: metaPerson(item.who), custom_data: { lead_event_source: "CRM", event_source: "crm", ...(item.value !== null ? { value: item.value, currency } : {}) },
});

/** What a fault says about the way there. Null: it is about what was sent. */
function fault(error: unknown): Outcome | null {
  if (!(error instanceof MetaApiError)) return { kind: "later", words: "Meta couldn't be reached." };
  if (error.badAppSecret) return { kind: "keys", words: "The app secret doesn't belong to this access token." };
  const code = metaErrorCode(error.metaCode);
  if (code === "TOKEN_INVALID") return { kind: "keys", words: "Meta doesn't accept the access token any more. Make a new one and enter it here." };
  if (code === "PERMISSION_MISSING") return { kind: "plan", words: NO_RIGHT };
  if (code === "RATE_LIMITED") return { kind: "later", words: "Meta asks us to wait." };
  if (code === "UNAVAILABLE" || error.metaCode === null || error.status >= 500) return { kind: "later", words: "Meta couldn't be reached." };
  return null;
}
const NO_RIGHT = "The access token has no right to this dataset. In Meta's business settings, assign the dataset to the system user of the token.";

/** Sends them. Meta refuses a whole message for one bad result, so a refused one is cut in halves until the bad one is found. */
export async function sendToMeta(connection: Connection, datasetId: string, items: Ready[], options: { currency: string; until: number }): Promise<Sent> {
  const keys = keysOf<MetaKeys>(connection), outcomes = new Map<string, Outcome>();
  let stop: Outcome | null = null, known = false;
  const give = (list: Ready[], outcome: Outcome) => { for (const item of list) outcomes.set(item.id, outcome); };
  const go = async (list: Ready[]): Promise<void> => {
    if (stop) return give(list, stop);
    if (Date.now() > options.until) return give(list, { kind: "held", words: "" });
    try {
      const answer = await call(keys, "POST", `${encodeURIComponent(datasetId)}/events`, {}, { data: list.map((item) => metaResult(item, options.currency)) });
      const taken = Number(answer.events_received);
      if (answer.events_received === undefined || !Number.isFinite(taken) || taken >= list.length) return give(list, { kind: "sent", words: "" });
    } catch (error) {
      stop = fault(error);
      // The same answer comes for a dataset that is gone: then it isn't about these people.
      if (!stop && !known) { try { await call(keys, "GET", encodeURIComponent(datasetId), { fields: "id" }); known = true; } catch (again) { stop = fault(again) ?? { kind: "plan", words: NO_RIGHT }; } }
      if (stop) return give(list, stop);
    }
    if (list.length === 1) return give(list, { kind: "refused", words: list[0].who.kind === "NUMBER" ? "Meta didn't take this result. It may not know the lead's number any more." : "Meta didn't take this result." });
    const middle = Math.ceil(list.length / 2);
    await go(list.slice(0, middle));
    await go(list.slice(middle));
  };
  if (items.length) await go(items);
  return { outcomes, requests: [] };
}

/** The datasets of an ad account, to choose from. */
export async function datasetsOf(connection: Connection, accountId: string): Promise<Array<{ id: string; name: string }>> {
  try {
    const rows = await pages(keysOf<MetaKeys>(connection), `act_${accountId.replace(/\D/g, "")}/adspixels`, { fields: "id,name" });
    return rows.map((item) => ({ id: String(item.id ?? ""), name: String(item.name ?? "").slice(0, 200) })).filter((item) => /^\d{1,30}$/.test(item.id)).slice(0, 200);
  } catch (error) { throw new SourceError(tell(error)); }
}
const tell = (error: unknown) => { const said = fault(error)?.words ?? NO_RIGHT; return said.endsWith("reached.") || said.endsWith("wait.") ? `${said} Try again in a few minutes.` : said; };

/** An invented person: Meta keeps test results too, so never a real one. */
export async function testMeta(connection: Connection, datasetId: string, eventName: string, testCode: string, currency: string): Promise<void> {
  const item: Ready = { id: `test-${Date.now()}`, eventName, happenedAt: new Date(), value: null, actionId: null, who: { kind: "PERSON", email: "test@example.com", phone: null } };
  try { await call(keysOf<MetaKeys>(connection), "POST", `${encodeURIComponent(datasetId)}/events`, {}, { data: [metaResult(item, currency)], test_event_code: testCode }); }
  catch (error) { throw new SourceError(fault(error) ? tell(error) : "Meta didn't take the test. Check the dataset and the test code."); }
}
