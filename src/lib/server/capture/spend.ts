import { randomUUID } from "node:crypto";
import { z } from "zod";
import { addMoney } from "@/lib/money-sum";
import { query, queryAsSystem, queryOne } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { withTransaction } from "@/lib/db/transaction";
import { writeAuditRow } from "@/lib/server/audit-write";
import { readConnection } from "@/lib/server/capture/connections";
import { googleSpend } from "@/lib/server/capture/google-ads";
import { metaSpend, type SpendRow } from "@/lib/server/capture/meta";
import { noteSpendFault, readSource, SourceError, type SourceRow } from "@/lib/server/capture/sources";
import { logEvent } from "@/lib/server/logger";

// What a source costs: read from its ad account per day and campaign, typed in for a period, or a price per new lead
// (that one is worked out in the reports). Never counted twice: a source has an ad account or a price, not both.

type Admin = { id: string; tenantId: string };
export async function workspaceCurrency(tenantId: string): Promise<string> {
  const row = await queryOne<{ currency: string | null }>(`select "featureFlags"->'generalSettings'->>'currency' as currency from "TenantConfig" where "tenantId" = $1 limit 1`, [tenantId]);
  return (row?.currency || "INR").toUpperCase();
}
const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);
const DAY = 24 * 60 * 60_000;

async function ask(source: Pick<SourceRow, "tenantId">, connectionId: string, accountId: string, from: string, to: string, campaigns: string[] = []) {
  const connection = await readConnection(source.tenantId, connectionId);
  if (!connection) throw new SourceError("The connection to the ad account was removed.");
  const answer = connection.kind === "META" ? await metaSpend(connection, accountId, from, to, campaigns) : await googleSpend(connection, accountId, from, to);
  const ours = await workspaceCurrency(source.tenantId);
  if (answer.rows.length && answer.currency.toUpperCase() !== ours) throw new SourceError(`The ad account is in ${answer.currency || "another currency"} and the workspace in ${ours}, so its costs can't be added up. Type them in instead.`);
  return { origin: connection.kind, rows: answer.rows };
}

/** The campaigns that cost something in the last 90 days, the dearest first, to choose from. */
export async function campaignsOf(tenantId: string, connectionId: string, accountId: string): Promise<Array<{ id: string; name: string; amount: number }>> {
  const { rows } = await ask({ tenantId }, connectionId, accountId, dayOf(Date.now() - 90 * DAY), dayOf(Date.now()));
  const found = new Map<string, { id: string; name: string; amount: number }>();
  for (const item of rows) { const had = found.get(item.campaignId) ?? { id: item.campaignId, name: item.campaignName, amount: 0 }; had.amount = addMoney(had.amount, item.amount); found.set(item.campaignId, had); }
  return [...found.values()].sort((a, b) => b.amount - a.amount).slice(0, 500);
}

/** Reads the last days again, because ad accounts correct them, and what was missed while it didn't work; at most, and the first time, 90 days. */
export async function readSpend(source: SourceRow): Promise<number> {
  const { spend } = source.settings;
  if (!spend) return 0;
  const from = dayOf(Math.max(Date.now() - 90 * DAY, source.spendReadAt ? new Date(source.spendReadAt).getTime() - 7 * DAY : 0)), to = dayOf(Date.now() + DAY / 2);
  const { origin, rows } = await ask(source, spend.connectionId, spend.accountId, from, dayOf(Date.now()), spend.campaigns);
  const wanted = rows.filter((item) => !spend.campaigns.length || spend.campaigns.includes(item.campaignId));
  const byDay = new Map<string, SpendRow>();
  for (const item of wanted) { const key = `${item.day}:${item.campaignId}`, had = byDay.get(key); byDay.set(key, had ? { ...had, amount: had.amount + item.amount, clicks: had.clicks + item.clicks, impressions: had.impressions + item.impressions } : item); }
  const all = [...byDay.values()];
  await withTransaction({ id: "", tenantId: source.tenantId } as never, async (tx) => {
    await tx.query(`delete from "CaptureSpend" where "tenantId" = $1 and "sourceId" = $2 and origin <> 'TYPED' and "fromDay" between $3::date and $4::date`, [source.tenantId, source.id, from, to]);
    await tx.query(
      `insert into "CaptureSpend" (id, "tenantId", "sourceId", origin, "fromDay", "toDay", amount, "campaignId", "campaignName", clicks, impressions)
       select gen_random_uuid()::text, $1, $2, $3, day, day, amount, campaign, name, clicks, impressions from unnest($4::date[], $5::numeric[], $6::text[], $7::text[], $8::bigint[], $9::bigint[]) as t(day, amount, campaign, name, clicks, impressions)`,
      [source.tenantId, source.id, origin, all.map((item) => item.day), all.map((item) => item.amount), all.map((item) => item.campaignId), all.map((item) => item.campaignName), all.map((item) => Math.round(item.clicks)), all.map((item) => Math.round(item.impressions))]);
    await tx.query(`update "CaptureSource" set "spendReadAt" = now() where "tenantId" = $1 and id = $2`, [source.tenantId, source.id]);
  });
  return all.length;
}

/** Four times a day for each source that has an ad account. */
export async function sweepSpend(until: number): Promise<number> {
  let read = 0;
  const tried = new Set<string>();
  while (Date.now() < until) {
    const due = (await queryAsSystem<{ id: string; tenantId: string }>(
      `select s.id, s."tenantId" from "CaptureSource" s join "Tenant" t on t.id = s."tenantId" and t.status = 'ACTIVE'
        where s."archivedAt" is null and s.settings->'spend' is not null and jsonb_typeof(s.settings->'spend') = 'object' and (s."spendReadAt" is null or s."spendReadAt" < now() - interval '6 hours')
          and (s."spendErrorAt" is null or s."spendErrorAt" < now() - interval '1 hour') and not s.id = any($1::text[]) order by s."spendReadAt" nulls first limit 1`, [[...tried]]))[0];
    if (!due) break;
    tried.add(due.id);
    await runInWorkspace(due.tenantId, async () => {
      const source = await readSource(due.tenantId, due.id);
      if (!source) return;
      try { read += await readSpend(source); await noteSpendFault(due.tenantId, due.id, null); }
      catch (error) {
        if (!(error instanceof SourceError)) throw error;
        await noteSpendFault(due.tenantId, due.id, error.message);
      }
    }).catch(() => logEvent("warn", "capture_spend_failed", { tenantId: due.tenantId, sourceId: due.id }));
  }
  return read;
}

// ---- Typed in ---------------------------------------------------------------------------------------------------

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose the days").refine((value) => !Number.isNaN(Date.parse(value)), "Choose the days");
export const typedSpend = z.object({ fromDay: day, toDay: day, amount: z.number().min(0).max(1_000_000_000), note: z.string().trim().max(300).default("") }).strict()
  .refine((value) => value.toDay >= value.fromDay, "The last day is before the first").refine((value) => Date.parse(value.toDay) - Date.parse(value.fromDay) <= 366 * DAY, "A period can have at most a year");
export type SpendShown = { id: string; origin: "TYPED" | "META" | "GOOGLE_ADS"; fromDay: string; toDay: string; amount: number; note: string | null; campaigns: number };

/** What was typed in line by line, and what was read by month. */
export async function listSpend(tenantId: string, sourceId: string): Promise<SpendShown[]> {
  return (await query<SpendShown>(
    `select id, origin, to_char("fromDay", 'YYYY-MM-DD') as "fromDay", to_char("toDay", 'YYYY-MM-DD') as "toDay", amount::float8 as amount, note, 0 as campaigns from "CaptureSpend" where "tenantId" = $1 and "sourceId" = $2 and origin = 'TYPED'
     union all
     select origin || ':' || to_char(date_trunc('month', "fromDay"), 'YYYY-MM'), origin, to_char(min("fromDay"), 'YYYY-MM-DD'), to_char(max("toDay"), 'YYYY-MM-DD'), sum(amount)::float8, null, count(distinct "campaignId")::int from "CaptureSpend" where "tenantId" = $1 and "sourceId" = $2 and origin <> 'TYPED' group by origin, date_trunc('month', "fromDay")
     order by "fromDay" desc, id limit 200`, [tenantId, sourceId]));
}
export async function addSpend(user: Admin, sourceId: string, input: unknown): Promise<string> {
  const parsed = typedSpend.safeParse(input);
  if (!parsed.success) throw new SourceError(parsed.error.issues[0]?.message ?? "Check the days and the amount.");
  const id = randomUUID(), { fromDay, toDay, amount, note } = parsed.data;
  await withTransaction({ id: user.id, tenantId: user.tenantId }, async (tx) => {
    const source = (await tx.query<{ name: string }>(`select name from "CaptureSource" where "tenantId" = $1 and id = $2 and "archivedAt" is null`, [user.tenantId, sourceId])).rows[0];
    if (!source) throw new Error("SOURCE_NOT_FOUND");
    await tx.query(`insert into "CaptureSpend" (id, "tenantId", "sourceId", origin, "fromDay", "toDay", amount, note, "createdBy") values ($1, $2, $3, 'TYPED', $4, $5, $6, $7, $8)`, [id, user.tenantId, sourceId, fromDay, toDay, amount, note || null, user.id]);
    await writeAuditRow(user as never, { action: "CREATE", entityType: "CAPTURE_SPEND", entityId: id, after: { source: source.name, fromDay, toDay, amount, note } }, tx);
  });
  return id;
}
export async function removeSpend(user: Admin, sourceId: string, id: string): Promise<void> {
  await withTransaction({ id: user.id, tenantId: user.tenantId }, async (tx) => {
    const gone = (await tx.query<{ fromDay: string; toDay: string; amount: string }>(`delete from "CaptureSpend" where "tenantId" = $1 and "sourceId" = $2 and id = $3 and origin = 'TYPED' returning to_char("fromDay", 'YYYY-MM-DD') as "fromDay", to_char("toDay", 'YYYY-MM-DD') as "toDay", amount`, [user.tenantId, sourceId, id])).rows[0];
    if (!gone) throw new Error("SPEND_NOT_FOUND");
    await writeAuditRow(user as never, { action: "DELETE", entityType: "CAPTURE_SPEND", entityId: id, before: gone }, tx);
  });
}
