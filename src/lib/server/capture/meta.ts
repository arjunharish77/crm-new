import { runInWorkspace } from "@/lib/db/tenant-context";
import { execute, query, queryAsSystem } from "@/lib/db/query";
import { META_LEAD_FIELDS, metaLead, metaNews, readMetaBody, type MetaLead } from "@/lib/capture/meta-lead";
import { readSourceSettings, type SourceSettings } from "@/lib/capture/sources";
import { metaErrorCode } from "@/lib/whatsapp/rules";
import { connectionFails, connectionForHook, connectionWorks, hookAddress, isDeadHook, keysOf, readConnection, setConfig, type Account, type Connection, type ConnectionConfig, type MetaKeys } from "@/lib/server/capture/connections";
import { keep, LaterError, processNow, Refused, setMetaReader } from "@/lib/server/capture/intake";
import { noteFault, readSource, SourceError, type SourceRow } from "@/lib/server/capture/sources";
import { logEvent } from "@/lib/server/logger";
import { call, MetaApiError, pages, signatureMatches, type MetaCredentials } from "@/lib/server/whatsapp/meta-client";
import { sameToken } from "@/lib/server/whatsapp/connections";

// Meta's lead forms with a workspace's own app and token. Meta says only that there is a lead; the lead is then read
// with the page's token. Missed ones are looked for once an hour, for the last week.

const NEEDED: Array<[string, string]> = [["leads_retrieval", "to read the leads"], ["pages_show_list", "to list the pages"], ["pages_read_engagement", "to read the forms"], ["pages_manage_metadata", "to be told of new leads"]];

/** What Meta said, in words for the admin. */
function words(error: unknown): string {
  if (error instanceof MetaApiError) {
    if (error.badAppSecret) return "The app secret doesn't belong to this access token.";
    const code = metaErrorCode(error.metaCode);
    if (code === "TOKEN_INVALID") return "Meta doesn't accept the access token any more. Make a new one and enter it here.";
    if (code === "PERMISSION_MISSING" || error.metaCode === 100) return "The access token has no right to this. Check its permissions and that the page is assigned to it.";
    if (code === "RATE_LIMITED") return "Meta asks us to wait. It is tried again.";
  }
  return "Meta couldn't be reached. Try again in a few minutes.";
}
const tokenIsOver = (error: unknown) => error instanceof MetaApiError && (error.badAppSecret || metaErrorCode(error.metaCode) === "TOKEN_INVALID");
const text = (value: unknown) => (typeof value === "string" || typeof value === "number" ? String(value).trim() : "");

/** Tries the keys and finds out what they open. Throws in words when they don't work. */
export async function lookAtMeta(keys: MetaKeys): Promise<Pick<ConnectionConfig, "pages" | "accounts" | "missing">> {
  try {
    const granted = new Set((await pages(keys, "me/permissions", {})).filter((item) => item.status === "granted").map((item) => text(item.permission)));
    const found = (await pages(keys, "me/accounts", { fields: "id,name" })).map((item) => ({ id: text(item.id), name: text(item.name).slice(0, 200) })).filter((item) => /^\d{1,30}$/.test(item.id)).slice(0, 200);
    const accounts: Account[] = granted.has("ads_read") || granted.has("ads_management")
      ? (await pages(keys, "me/adaccounts", { fields: "account_id,name,currency" }).catch(() => [])).map((item) => ({ id: text(item.account_id), name: text(item.name).slice(0, 200), currency: text(item.currency).slice(0, 3) })).filter((item) => /^\d{1,30}$/.test(item.id)).slice(0, 200) : [];
    return { pages: found, accounts, missing: NEEDED.filter(([name]) => !granted.has(name)).map(([name, why]) => `${name} (${why})`) };
  } catch (error) { throw new SourceError(words(error)); }
}

/**
 * Asks Meta to post new leads of this app's pages to the CRM. An app has one address for its pages: when another system
 * has it, that is said and left alone.
 */
export async function switchHookOn(connection: Connection): Promise<ConnectionConfig["hook"]> {
  const keys = keysOf<MetaKeys>(connection), { appId } = connection.config, address = hookAddress(connection.id), checkedAt = new Date().toISOString();
  const app: MetaCredentials = { accessToken: `${appId}|${keys.appSecret}`, appSecret: keys.appSecret };
  let hook: ConnectionConfig["hook"];
  try {
    const now = (await pages(app, `${appId}/subscriptions`, {})).find((item) => item.object === "page" && item.active !== false), theirs = text(now?.callback_url), free = !theirs || (theirs !== address && (await isDeadHook(theirs)));
    const fields = (Array.isArray(now?.fields) ? now.fields : []).map((item) => (typeof item === "string" ? item : text((item as Record<string, unknown>)?.name))).filter(Boolean);
    if (!free && theirs !== address) hook = { on: false, checkedAt, note: "This app already sends its pages' news to another system. Use an app of its own for the CRM. Until then new leads are fetched once an hour." };
    else {
      if (free || !fields.includes("leadgen")) await call(app, "POST", `${appId}/subscriptions`, {}, { object: "page", callback_url: address, fields: [...new Set([...fields, "leadgen"])].join(","), verify_token: keys.verifyToken });
      hook = { on: true, checkedAt };
    }
  } catch (error) {
    hook = { on: false, checkedAt, note: error instanceof MetaApiError && error.metaCode === 2200 ? "Meta couldn't open the CRM's address to check it. New leads are fetched once an hour." : `${words(error)} Until it works, new leads are fetched once an hour.` };
  }
  await setConfig(connection.tenantId, connection.id, { hook });
  return hook;
}

// A page's own token, asked for with the connection's. Kept for ten minutes in this process.
const tokens = new Map<string, { token: string; until: number }>();
export const forgetPageTokens = () => tokens.clear();
async function pageKeys(connection: Connection, pageId: string): Promise<MetaCredentials> {
  const keys = keysOf<MetaKeys>(connection), at = `${connection.id}:${pageId}`, had = tokens.get(at);
  if (had && had.until > Date.now()) return { accessToken: had.token, appSecret: keys.appSecret };
  const token = text((await call(keys, "GET", encodeURIComponent(pageId), { fields: "access_token" })).access_token);
  if (!token) throw new MetaApiError(10, 403);
  if (tokens.size > 500) tokens.clear();
  tokens.set(at, { token, until: Date.now() + 10 * 60_000 });
  return { accessToken: token, appSecret: keys.appSecret };
}

export type MetaForm = { id: string; name: string; isActive: boolean; questions: string[] };
export async function formsOfPage(connection: Connection, pageId: string): Promise<MetaForm[]> {
  try {
    const rows = await pages(await pageKeys(connection, pageId), `${encodeURIComponent(pageId)}/leadgen_forms`, { fields: "id,name,status,questions" });
    return rows.map((item) => ({ id: text(item.id), name: text(item.name).slice(0, 200), isActive: item.status === "ACTIVE", questions: (Array.isArray(item.questions) ? item.questions : []).map((question) => text((question as Record<string, unknown>)?.key).slice(0, 200)).filter(Boolean).slice(0, 100) })).filter((item) => /^\d{1,30}$/.test(item.id));
  } catch (error) { throw new SourceError(words(error)); }
}
/** Has the page tell the app about new leads. */
export async function followPage(connection: Connection, pageId: string): Promise<void> {
  try { await call(await pageKeys(connection, pageId), "POST", `${encodeURIComponent(pageId)}/subscribed_apps`, {}, { subscribed_fields: "leadgen" }); }
  catch (error) { throw new SourceError(`The page couldn't be connected. ${words(error)}`); }
}

// ---- Leads ------------------------------------------------------------------------------------------------------

async function failed(connection: Connection, error: unknown): Promise<never> {
  if (tokenIsOver(error)) { forgetPageTokens(); await connectionFails(connection, words(error)); }
  // A lead Meta doesn't know (any more), or that belongs to a form that was deleted.
  if (error instanceof MetaApiError && error.metaCode === 100 && error.status === 400) throw new Refused("Meta doesn't give this lead any more, or the access token has no right to it.");
  throw error instanceof MetaApiError ? new LaterError(words(error)) : error;
}
setMetaReader(async (setup, meta) => {
  const connection = setup.source.connectionId ? await readConnection(setup.source.tenantId, setup.source.connectionId) : null;
  if (!connection) throw new Refused("The Meta connection was removed.");
  let lead: MetaLead | null;
  try { lead = metaLead(await call(await pageKeys(connection, meta.pageId), "GET", encodeURIComponent(meta.leadId), { fields: META_LEAD_FIELDS })); }
  catch (error) { return failed(connection, error); }
  if (!lead) throw new LaterError("Meta sent an empty lead.");
  await connectionWorks(connection);
  return { values: lead.values, campaign: { ...lead.campaign, ...formName(setup.source.settings, meta.formId) }, test: lead.test };
});
const formName = (settings: SourceSettings, formId: string): Record<string, string> => { const name = settings.forms.find((form) => form.id === formId)?.name; return name ? { form: name } : {}; };

/** The source a form belongs to: one that names it, else one that takes all forms of the page. */
export function sourceForForm<T extends { settings: SourceSettings }>(sources: T[], pageId: string, formId: string): T | null {
  const here = sources.filter((source) => source.settings.page?.id === pageId);
  return here.find((source) => source.settings.forms.some((form) => form.id === formId)) ?? here.find((source) => !source.settings.forms.length) ?? null;
}
const sourcesOf = async (connection: Pick<Connection, "id" | "tenantId">) =>
  (await query<Record<string, any>>(`select * from "CaptureSource" where "tenantId" = $1 and "connectionId" = $2 and kind = 'META' and "archivedAt" is null`, [connection.tenantId, connection.id])).map((item) => ({ ...item, settings: readSourceSettings(item.settings) }) as SourceRow);

/** Meta's one-time check of the address: the word to echo, or null. */
export async function verifyMetaHook(connectionId: string, params: URLSearchParams): Promise<string | null> {
  const challenge = params.get("hub.challenge") ?? "";
  if (params.get("hub.mode") !== "subscribe" || !/^[A-Za-z0-9_-]{1,200}$/.test(challenge)) return null;
  const connection = await connectionForHook(connectionId);
  return connection && sameToken(params.get("hub.verify_token") ?? "", keysOf<MetaKeys>(connection).verifyToken) ? challenge : null;
}
/** Keeps the news of one signed message. Null for an unknown connection or a wrong signature. */
export async function receiveMetaHook(connectionId: string, raw: Buffer, signature: string | null): Promise<{ tenantId: string; eventIds: string[] } | null> {
  const connection = await connectionForHook(connectionId);
  if (!connection || !signatureMatches(raw, signature, keysOf<MetaKeys>(connection).appSecret)) return null;
  const news = metaNews(readMetaBody(raw.toString("utf8")));
  return runInWorkspace(connection.tenantId, async () => {
    const eventIds: string[] = [], sources = news.length ? await sourcesOf(connection) : [];
    for (const item of news) {
      const source = sourceForForm(sources, item.pageId, item.formId);
      if (!source) { await setConfig(connection.tenantId, connection.id, { unmatched: { formId: item.formId, pageId: item.pageId, at: new Date().toISOString() } }); continue; }
      // Switched off: what comes meanwhile is found when it is switched on again, for a week.
      if (!source.isActive) continue;
      const kept = await keep(source, { values: {}, externalId: item.leadId, meta: item });
      if (!kept.repeat) eventIds.push(kept.id);
    }
    return { tenantId: connection.tenantId, eventIds };
  });
}
export async function processMetaNews(received: { tenantId: string; eventIds: string[] }) {
  for (const id of received.eventIds) await processNow(received.tenantId, id).catch(() => undefined);
}

const DAY = 24 * 60 * 60_000;
/** Leads of a source's forms since a moment that didn't come by themselves. Returns how many. */
export async function fetchMissed(source: SourceRow, since: Date): Promise<number> {
  const connection = source.connectionId ? await readConnection(source.tenantId, source.connectionId) : null, page = source.settings.page;
  if (!connection || !page) throw new SourceError("The source has no page yet.");
  let found = 0;
  try {
    const keys = await pageKeys(connection, page.id), others = await sourcesOf(connection);
    const forms = source.settings.forms.length ? source.settings.forms.map((form) => form.id)
      : (await pages(keys, `${encodeURIComponent(page.id)}/leadgen_forms`, { fields: "id" })).map((item) => text(item.id)).filter((id) => /^\d{1,30}$/.test(id) && sourceForForm(others, page.id, id)?.id === source.id);
    let skipped: { form: string; error: MetaApiError } | null = null;
    for (const formId of forms) {
      let rows: Awaited<ReturnType<typeof pages>>;
      // One form that can't be read, for example because it was deleted, doesn't keep the leads of the others away.
      try { rows = await pages(keys, `${encodeURIComponent(formId)}/leads`, { fields: META_LEAD_FIELDS, filtering: JSON.stringify([{ field: "time_created", operator: "GREATER_THAN", value: Math.floor(since.getTime() / 1000) }]) }); }
      catch (error) {
        if (!(error instanceof MetaApiError) || tokenIsOver(error) || metaErrorCode(error.metaCode) === "RATE_LIMITED") throw error;
        skipped ??= { form: formName(source.settings, formId).form ?? formId, error };
        continue;
      }
      for (const row of rows) {
        const lead = metaLead(row);
        if (!lead) continue;
        const kept = await keep(source, { values: lead.values, campaign: { ...lead.campaign, ...formName(source.settings, formId) }, externalId: lead.leadId, test: lead.test, meta: { leadId: lead.leadId, formId, pageId: page.id } });
        if (!kept.repeat && kept.status === "WAITING") found += 1;
      }
    }
    await connectionWorks(connection);
    if (skipped) throw new SourceError(`The form “${skipped.form}” couldn't be read. ${words(skipped.error)}`);
    await noteFault(source.tenantId, source.id, null);
  } catch (error) {
    if (tokenIsOver(error)) { forgetPageTokens(); await connectionFails(connection, words(error)); }
    const said = error instanceof MetaApiError ? words(error) : error instanceof SourceError ? error.message : null;
    if (said) { await noteFault(source.tenantId, source.id, said); throw new SourceError(said); }
    throw error;
  }
  return found;
}

/** The worker's hourly look for missed leads, one source after another. */
export async function sweepMeta(until: number): Promise<number> {
  let found = 0;
  while (Date.now() < until) {
    // Claimed by the time of the try, so that two workers don't ask for the same. How far it was looked through moves on
    // only when it worked: after a day without a valid token the leads of that day are still found.
    const due = (await queryAsSystem<{ id: string; tenantId: string; since: Date; now: Date }>(
      `with due as materialized (select s.id, s."sweptAt" as before, s."createdAt" from "CaptureSource" s join "Tenant" t on t.id = s."tenantId" and t.status = 'ACTIVE' join "CaptureConnection" c on c.id = s."connectionId" and c."isActive"
                                  where s.kind = 'META' and s."isActive" and s."archivedAt" is null and (s."sweepTriedAt" is null or s."sweepTriedAt" < now() - interval '1 hour') order by s."sweepTriedAt" nulls first limit 1 for update of s skip locked)
       update "CaptureSource" s set "sweepTriedAt" = now() from due where s.id = due.id returning s.id, s."tenantId", greatest(due."createdAt", now() - interval '7 days', coalesce(due.before - interval '2 hours', now() - interval '7 days')) as since, now() as now`))[0];
    if (!due) break;
    await runInWorkspace(due.tenantId, async () => {
      const source = await readSource(due.tenantId, due.id);
      if (!source) return;
      found += await fetchMissed(source, new Date(due.since));
      // Not when its forms were changed, or new keys entered, in the meantime: then it is to be looked through again.
      await execute(`update "CaptureSource" set "sweptAt" = $3 where "tenantId" = $1 and id = $2 and "sweepTriedAt" is not null`, [due.tenantId, due.id, due.now]);
    }).catch((error) => logEvent("warn", "capture_meta_sweep_failed", { tenantId: due.tenantId, sourceId: due.id, error: error instanceof SourceError ? error.message : "unknown" }));
  }
  return found;
}
/** Asked for by the admin: the last seven days, also from before the source was made. */
export const fetchWeek = (source: SourceRow) => fetchMissed(source, new Date(Date.now() - 7 * DAY));

// ---- What the ads cost ------------------------------------------------------------------------------------------

export type SpendRow = { day: string; campaignId: string; campaignName: string; amount: number; clicks: number; impressions: number };
export async function metaSpend(connection: Connection, accountId: string, from: string, to: string, campaigns: string[] = []): Promise<{ currency: string; rows: SpendRow[] }> {
  const keys = keysOf<MetaKeys>(connection), account = `act_${accountId.replace(/\D/g, "")}`;
  try {
    const currency = text((await call(keys, "GET", account, { fields: "currency" })).currency);
    const rows: Awaited<ReturnType<typeof pages>> = [];
    // Ten days at a time: a big account has more lines in three months than Meta gives in one go.
    for (let at = Date.parse(from); at <= Date.parse(to); at += 10 * DAY) {
      const until = Math.min(at + 9 * DAY, Date.parse(to)), dayOf = (time: number) => new Date(time).toISOString().slice(0, 10);
      rows.push(...await pages(keys, `${account}/insights`, {
        level: "campaign", time_increment: "1", time_range: JSON.stringify({ since: dayOf(at), until: dayOf(until) }), fields: "campaign_id,campaign_name,spend,clicks,impressions",
        ...(campaigns.length ? { filtering: JSON.stringify([{ field: "campaign.id", operator: "IN", value: campaigns }]) } : {}),
      }));
    }
    return { currency, rows: rows.map((item) => ({ day: text(item.date_start), campaignId: text(item.campaign_id), campaignName: text(item.campaign_name).slice(0, 300), amount: Number(item.spend) || 0, clicks: Number(item.clicks) || 0, impressions: Number(item.impressions) || 0 })).filter((item) => /^\d{4}-\d{2}-\d{2}$/.test(item.day)) };
  } catch (error) {
    if (tokenIsOver(error)) await connectionFails(connection, words(error));
    throw new SourceError(words(error));
  }
}

/** For the smoke: as if the hour were over. */
export const sweepSoon = (tenantId: string, id: string) => execute(`update "CaptureSource" set "sweepTriedAt" = now() - interval '2 hours' where "tenantId" = $1 and id = $2`, [tenantId, id]);
