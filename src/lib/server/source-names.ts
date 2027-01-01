import { randomUUID } from "crypto";
import { execute, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { MAX_SOURCE_NAME, pieceNamesSource, type SourceJoinPreview, type SourceJoinProgress, type SourceRow } from "@/lib/source-names";
import { sourceKeySql } from "@/lib/source-match";
import { usedBy, type UseKind } from "@/lib/used-by";
import { UserError } from "@/lib/user-error";
import { writeAuditRow, type AuditWriter } from "@/lib/server/audit-write";
import { invalidateReportRollupsForTenant } from "@/lib/server/report-rollups";
import { SETUPS } from "@/lib/server/used-by";

// Settings › Sources (owner, 1 Jan 2027): what an admin decides about the sources the leads brought in. The list itself
// makes itself (lib/server/lead-sources.ts).
//
// Joining "FB" to "Facebook": from that moment the database gives every lead that arrives as "FB" the other name
// (migration 0241), then the leads that are there change, some at a time. Each old spelling is kept, so an undo can give
// it back: first "FB" is a source of its own again, then the leads. One workspace's changes of sources go one after
// another. A press that stops half way is finished by the next one: the work that is left can be read from the leads.

type Admin = AuditWriter & { tenantId: string };
const KEY = sourceKeySql("source");
const LEADS_AT_ONCE = 1000;
/** How long one press works before it answers and the page asks for the rest. */
const WORK_MS = 15_000;

/** A name typed by an admin. The names leads brought stay as they are: old ones can have a line break, which is part of their key. */
const clean = (name: unknown) => String(name ?? "").replace(/[\u0000-\u001f]+/g, " ").replace(/^ +| +$/g, "");
const inTurn = (tx: Queryable, tenantId: string) => tx.query("select pg_advisory_xact_lock(hashtextextended('lead-sources:' || $1, 0))", [tenantId]);

type NameRow = { key: string; name: string; state: "SHOWN" | "HIDDEN" | "JOINED"; intoKey: string | null; intoName: string | null };
const nameRow = (tx: Queryable, tenantId: string, key: string) => queryOne<NameRow>(`select key, name, state, "intoKey", "intoName" from "LeadSourceName" where "tenantId" = $1 and key = $2`, [tenantId, key], tx);
const usedSpelling = async (tx: Queryable | undefined, tenantId: string, key: string) =>
  (await queryOne<{ name: string | null }>(`select mode() within group (order by btrim(source)) as name from "Lead" where "tenantId" = $1 and ${KEY} = $2`, [tenantId, key], tx))?.name ?? null;
const leadsWith = async (tx: Queryable, tenantId: string, key: string) =>
  (await queryOne<{ count: number }>(`select count(*)::int as count from "Lead" where "tenantId" = $1 and ${KEY} = $2`, [tenantId, key], tx))!.count;

const save = (tx: Queryable, user: Admin, name: string, state: string, into: { key: string; name: string } | null = null) => execute(
  `insert into "LeadSourceName" ("tenantId", key, name, state, "intoKey", "intoName", "updatedBy") values ($1, lower(btrim($2::text)), $2, $3, $4, $5, $6)
   on conflict ("tenantId", key) do update set state = excluded.state, "intoKey" = excluded."intoKey", "intoName" = excluded."intoName", "updatedBy" = excluded."updatedBy", "updatedAt" = now()`,
  [user.tenantId, name, state, into?.key ?? null, into?.name ?? null, user.id], tx);
const audit = (user: Admin, tx: Queryable, id: string, before: unknown, after: unknown, more: Record<string, unknown> = {}) =>
  writeAuditRow(user, { action: "UPDATE", entityType: "LEAD_SOURCE_NAME", entityId: id, before, after, extraMetadata: more }, tx);

export async function listSourceNames(tenantId: string): Promise<SourceRow[]> {
  const [spelled, named, joins] = await Promise.all([
    query<{ key: string; text: string; leads: number; all: number }>(
      `select ${KEY} as key, btrim(source) as text, count(*) filter (where "deletedAt" is null and "mergedIntoId" is null)::int as leads, count(*)::int as all from "Lead" where "tenantId" = $1 and btrim(source) <> '' group by 1, 2 order by 3 desc, 2`, [tenantId]),
    query<NameRow>(`select key, name, state, "intoKey", "intoName" from "LeadSourceName" where "tenantId" = $1`, [tenantId]),
    query<{ id: string; fromKey: string; leadCount: number }>(`select distinct on ("fromKey") id, "fromKey", "leadCount" from "LeadSourceJoin" where "tenantId" = $1 and "undoneAt" is null order by "fromKey", "createdAt" desc, id`, [tenantId]),
  ]);
  const rows = new Map<string, SourceRow>();
  const row = (key: string, name: string) => rows.get(key) ?? rows.set(key, { key, name, state: "SHOWN", leads: 0, spellings: [], into: null, left: 0, undo: null }).get(key)!;
  for (const { key, text, leads, all } of spelled) {
    const source = row(key, text);
    source.leads += leads;
    source.left += all;
    if (leads) source.spellings.push({ text, leads });
  }
  const joinOf = new Map(joins.map((join) => [join.fromKey, join]));
  for (const { key, name, state, intoKey, intoName } of named) {
    const source = row(key, name), join = state === "JOINED" ? joinOf.get(key) : undefined;
    Object.assign(source, { state, into: state === "JOINED" ? { key: intoKey!, name: intoName! } : null, undo: join ? { joinId: join.id, leads: join.leadCount } : null });
  }
  for (const source of rows.values()) if (source.state !== "JOINED") source.left = 0;
  // Only leads in the recycle bin have it: nothing to choose or to decide.
  return [...rows.values()].filter((source) => source.leads || named.some((item) => item.key === source.key)).sort((a, b) => b.leads - a.leads || a.name.localeCompare(b.name));
}

export async function addSourceName(user: Admin, typed: string): Promise<void> {
  const name = clean(typed);
  if (!name) throw new UserError("SOURCE_NAME_MISSING", "Write the name of the source.");
  if (name.length > MAX_SOURCE_NAME) throw new UserError("SOURCE_NAME_LONG", `A source can have at most ${MAX_SOURCE_NAME} characters.`);
  await withTransaction(user, async (tx) => {
    await inTurn(tx, user.tenantId);
    const key = (await queryOne<{ key: string }>("select lower(btrim($1::text)) as key", [name], tx))!.key, known = await nameRow(tx, user.tenantId, key);
    if (known?.state === "JOINED") throw new UserError("SOURCE_JOINED", `"${known.name}" is joined to "${known.intoName}". Undo that first.`);
    if (known?.state === "SHOWN" || (!known && (await usedSpelling(tx, user.tenantId, key)))) throw new UserError("SOURCE_KNOWN", "This source is in the list already.");
    await save(tx, user, name, "SHOWN");
    await audit(user, tx, key, known ? { shown: false } : null, { name: known?.name ?? name, shown: true });
  });
}

export async function showSourceName(user: Admin, key: string, shown: boolean): Promise<void> {
  await withTransaction(user, async (tx) => {
    await inTurn(tx, user.tenantId);
    const known = await nameRow(tx, user.tenantId, key), used = await usedSpelling(tx, user.tenantId, key), name = used ?? known?.name;
    if (!name) throw new UserError("SOURCE_NOT_FOUND", "This source is no longer there.", 404);
    if (known?.state === "JOINED") throw new UserError("SOURCE_JOINED", `"${known.name}" is joined to "${known.intoName}". Undo that first.`);
    if ((known?.state !== "HIDDEN") === shown) return;
    // Shown again, one that leads brought is in the list because of them and for who can see them, not for everybody.
    if (shown && used) await execute(`delete from "LeadSourceName" where "tenantId" = $1 and key = $2`, [user.tenantId, key], tx);
    else await save(tx, user, name, shown ? "SHOWN" : "HIDDEN");
    await audit(user, tx, key, { name, shown: !shown }, { name, shown });
  });
}

/** Both sides of a join as they stand, or why it can't be done. "FB" into "Meta", which is joined to "Facebook", goes to "Facebook". */
async function readJoin(tx: Queryable, tenantId: string, fromKey: string, intoKey: string) {
  const [from, into] = [await nameRow(tx, tenantId, fromKey), await nameRow(tx, tenantId, intoKey)];
  const end = into?.state === "JOINED" ? { key: into.intoKey!, name: into.intoName! } : null;
  const fromName = (await usedSpelling(tx, tenantId, fromKey)) ?? from?.name, intoName = end?.name ?? (await usedSpelling(tx, tenantId, intoKey)) ?? into?.name;
  if (!fromName || !intoName) throw new UserError("SOURCE_NOT_FOUND", "This source is no longer there.", 404);
  if (fromKey === (end?.key ?? intoKey)) throw new UserError("SOURCE_JOIN_CIRCLE", fromKey === intoKey ? "Choose two different sources." : `"${into!.name}" is joined to "${fromName}" already. Undo that first.`);
  if (into?.state === "HIDDEN") throw new UserError("SOURCE_HIDDEN", `"${intoName}" is hidden. Show it first.`);
  return { from, fromName, into: { key: end?.key ?? intoKey, name: intoName } };
}

export async function previewSourceJoin(user: { id: string; tenantId: string }, fromKey: string, intoKey: string): Promise<SourceJoinPreview> {
  return withTransaction(user, async (tx) => {
    const { from, fromName, into } = await readJoin(tx, user.tenantId, fromKey, intoKey);
    if (from?.state === "JOINED") throw new UserError("SOURCE_JOINED", `"${from.name}" is joined to "${from.intoName}" already.`);
    const count = (await queryOne<{ leads: number; away: number }>(
      `select count(*) filter (where "deletedAt" is null and "mergedIntoId" is null)::int as leads, count(*) filter (where "deletedAt" is not null or "mergedIntoId" is not null)::int as away from "Lead" where "tenantId" = $1 and ${KEY} = $2`, [user.tenantId, fromKey], tx))!;
    return { from: fromName, into: into.name, ...count, uses: await sourceUses(user, fromKey, tx) };
  });
}

/** Joins a source to another, or goes on with a join that was not finished. */
export async function joinSources(user: Admin, fromKey: string, intoKey: string): Promise<SourceJoinProgress> {
  const joinId = await withTransaction(user, async (tx) => {
    await inTurn(tx, user.tenantId);
    const { from, fromName, into } = await readJoin(tx, user.tenantId, fromKey, intoKey);
    if (from?.state === "JOINED") {
      const open = from.intoKey === into.key ? await queryOne<{ id: string }>(`select id from "LeadSourceJoin" where "tenantId" = $1 and "fromKey" = $2 and "undoneAt" is null order by "createdAt" desc, id limit 1`, [user.tenantId, fromKey], tx) : null;
      if (!open) throw new UserError("SOURCE_JOINED", `"${from.name}" is joined to "${from.intoName}" already.`, 409);
      return open.id;
    }
    // "A" on its way to "B" must be there before "B" goes to "C", or an undo could not tell them apart.
    const unfinished = await queryOne<{ name: string }>(`select n.name from "LeadSourceName" n where n."tenantId" = $1 and n.state = 'JOINED' and n."intoKey" = $2 and exists (select 1 from "Lead" l where l."tenantId" = $1 and ${sourceKeySql("l.source")} = n.key) limit 1`, [user.tenantId, fromKey], tx);
    if (unfinished) throw new UserError("SOURCE_JOIN_UNFINISHED", `Some leads of "${unfinished.name}" still have to get the name "${fromName}". Finish that first.`, 409);
    const id = randomUUID(), leads = await leadsWith(tx, user.tenantId, fromKey);
    await save(tx, user, fromName, "JOINED", into);
    // What was joined to this one goes along.
    await execute(`update "LeadSourceName" set "intoKey" = $3, "intoName" = $4, "updatedAt" = now() where "tenantId" = $1 and state = 'JOINED' and "intoKey" = $2`, [user.tenantId, fromKey, into.key, into.name], tx);
    await execute(`insert into "LeadSourceJoin" (id, "tenantId", "fromKey", "fromName", "intoKey", "intoName", "createdBy") values ($1, $2, $3, $4, $5, $6, $7)`, [id, user.tenantId, fromKey, fromName, into.key, into.name, user.id], tx);
    await audit(user, tx, id, { name: fromName }, { joinedTo: into.name }, { leads });
    return id;
  });
  // The name its leads get is read each time: somebody may have joined that one on meanwhile, as the database does for new leads.
  return work(user, joinId, async (tx, join) => {
    const moved = await tx.query(
      `with picked as (select id, source from "Lead" where "tenantId" = $1 and ${KEY} = $2 order by id limit ${LEADS_AT_ONCE} for update),
            kept as (insert into "LeadSourceJoinLead" ("joinId", "leadId", "tenantId", source) select $4, id, $1, source from picked on conflict do nothing)
       update "Lead" l set source = $3 from picked where l."tenantId" = $1 and l.id = picked.id returning l.id`, [user.tenantId, join.fromKey, join.intoName, joinId]);
    if (moved.rows.length) await execute(`update "LeadSourceJoin" set "leadCount" = "leadCount" + $3 where "tenantId" = $1 and id = $2`, [user.tenantId, joinId, moved.rows.length], tx);
    return { picked: moved.rows.length, changed: moved.rows.length };
  }, (tx, join) => leadsWith(tx, user.tenantId, join.fromKey), false);
}

/** Gives the leads of a join their old spelling back, where they still have the name the join gave them. */
export async function undoSourceJoin(user: Admin, joinId: string): Promise<SourceJoinProgress> {
  await withTransaction(user, async (tx) => {
    await inTurn(tx, user.tenantId);
    const join = await queryOne<JoinRow>(`select * from "LeadSourceJoin" where "tenantId" = $1 and id = $2`, [user.tenantId, joinId], tx);
    if (!join) throw new UserError("SOURCE_JOIN_NOT_FOUND", "This join is no longer there.", 404);
    if (join.undoneAt) return;
    const onward = await nameRow(tx, user.tenantId, join.intoKey);
    if (onward?.state === "JOINED") throw new UserError("SOURCE_JOINED_ON", `"${join.intoName}" was joined to "${onward.intoName}" after this. Undo that first.`, 409);
    await execute(`update "LeadSourceJoin" set "undoneAt" = now(), "undoneBy" = $3 where "tenantId" = $1 and id = $2`, [user.tenantId, joinId, user.id], tx);
    // A source of its own again, before any lead gets the name back: the database would change it to the other one.
    await execute(`delete from "LeadSourceName" where "tenantId" = $1 and key = $2 and state = 'JOINED'`, [user.tenantId, join.fromKey], tx);
    // Offered also when none of its leads is left: it was in the list before.
    if (!join.leadCount) await save(tx, user, join.fromName, "SHOWN");
    await pointBack(tx, user.tenantId, join);
    const leads = (await queryOne<{ count: number }>(`select count(*)::int as count from "LeadSourceJoinLead" j join "Lead" l on l.id = j."leadId" and l."tenantId" = $1 where j."tenantId" = $1 and j."joinId" = $2 and l.source = $3`, [user.tenantId, joinId, join.intoName], tx))!.count;
    await audit(user, tx, joinId, { joinedTo: join.intoName }, { name: join.fromName }, { leads });
  });
  return work(user, joinId, async (tx, join) => {
    // A lead that was given another source since keeps it.
    const given = (await tx.query(
      `with picked as (delete from "LeadSourceJoinLead" where ctid in (select ctid from "LeadSourceJoinLead" where "tenantId" = $1 and "joinId" = $2 order by "leadId" limit ${LEADS_AT_ONCE} for update) returning "leadId", source),
            given as (update "Lead" l set source = picked.source from picked where l."tenantId" = $1 and l.id = picked."leadId" and l.source = $3 returning l.id)
       select (select count(*) from picked)::int as picked, (select count(*) from given)::int as changed`, [user.tenantId, joinId, join.intoName])).rows[0];
    return { picked: given.picked as number, changed: given.changed as number };
  }, async (tx) => (await queryOne<{ count: number }>(`select count(*)::int as count from "LeadSourceJoinLead" where "tenantId" = $1 and "joinId" = $2`, [user.tenantId, joinId], tx))!.count, true);
}

/** After "B" left "C": what was joined to "B" before goes to "B" again. Read from the joins that still stand. */
async function pointBack(tx: Queryable, tenantId: string, undone: JoinRow) {
  const joins = new Map((await query<JoinRow>(`select distinct on ("fromKey") * from "LeadSourceJoin" where "tenantId" = $1 and "undoneAt" is null order by "fromKey", "createdAt" desc, id`, [tenantId], tx)).map((join) => [join.fromKey, join]));
  for (const { key } of await query<{ key: string }>(`select key from "LeadSourceName" where "tenantId" = $1 and state = 'JOINED' and "intoKey" = $2`, [tenantId, undone.intoKey], tx)) {
    let end = joins.get(key);
    for (let steps = 0; end && joins.has(end.intoKey) && steps < 100; steps++) end = joins.get(end.intoKey);
    if (end && end.intoKey !== undone.intoKey) await execute(`update "LeadSourceName" set "intoKey" = $3, "intoName" = $4, "updatedAt" = now() where "tenantId" = $1 and key = $2`, [tenantId, key, end.intoKey, end.intoName], tx);
  }
}

type JoinRow = { id: string; fromKey: string; fromName: string; intoKey: string; intoName: string; leadCount: number; undoneAt: unknown };

async function work(user: Admin, joinId: string, step: (tx: Queryable, join: JoinRow) => Promise<{ picked: number; changed: number }>, rest: (tx: Queryable, join: JoinRow) => Promise<number>, undoing: boolean): Promise<SourceJoinProgress> {
  const until = Date.now() + WORK_MS;
  let changed = 0, left = 0;
  try {
    for (;;) {
      const done = await withTransaction(user, async (tx) => {
        await inTurn(tx, user.tenantId);
        const join = await queryOne<JoinRow>(`select * from "LeadSourceJoin" where "tenantId" = $1 and id = $2`, [user.tenantId, joinId], tx);
        // Undone by somebody while this was going on: the rest stays as it is.
        if (!join || !!join.undoneAt !== undoing) return true;
        const onward = undoing ? null : await nameRow(tx, user.tenantId, join.fromKey);
        const result = await step(tx, onward?.state === "JOINED" ? { ...join, intoName: onward.intoName! } : join);
        changed += result.changed;
        left = result.picked < LEADS_AT_ONCE ? 0 : await rest(tx, join);
        return !left;
      });
      if (done || Date.now() > until) break;
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes("DUPLICATE_RULE_BLOCK")) throw new UserError("SOURCE_DUPLICATE_RULE", "One of your duplicate rules compares the Source, and it stops this change. Switch that rule off first.", 409);
    throw error;
  } finally {
    if (changed) await invalidateReportRollupsForTenant(user.tenantId).catch(() => undefined);
  }
  return { joinId, changed, left };
}

// What an admin set up that names a source: $1 = the workspace, $2 = the person asking, as in used-by.ts.
const MORE: Array<[UseKind, string]> = [
  ["scoringRule", `select t.name, jsonb_build_object('field', t."fieldKey", 'value', t.value)::text as text from "LeadScoringRule" t where t."tenantId" = $1 and t."deletedAt" is null`],
  ["assignmentRule", `select t.name, (select string_agg(jsonb_build_object('field', c.field, 'value', c.value)::text, ' ') from "DistributionCondition" c where c."tenantId" = t."tenantId" and c."ruleId" = t.id) as text from "AssignmentRule" t where t."tenantId" = $1 and t."deletedAt" is null`],
  ["callScript", `select t.name, t."matchConditions"::text as text from "CallScript" t where t."tenantId" = $1`],
  ["commissionRule", `select t.name, t.conditions::text as text from "CommissionRule" t where t."tenantId" = $1 and t."deletedAt" is null`],
  ["senderRule", `select t.name, t.conditions::text as text from "CommunicationRoutingRule" t where t."tenantId" = $1 and t.status = 'ACTIVE'`],
];
// A condition about the source, or a setting of that name with its value.
// What only gives new leads a source (ads, agencies, portals) is left out: those leads get the other name by themselves.
const PIECES = String.raw`(\{[^{}]*"(?:lead\.)?source"[^{}]*\}|"(?:leadSource|sources?|lead\.source)"\s*:\s*(?:"(?:[^"\\]|\\.)*"|\[[^\[\]]*\]))`;

/** What names this source. Its leads get another name, so these would no longer find them. */
async function sourceUses(user: { id: string; tenantId: string }, key: string, tx: Queryable) {
  const found = new Map<UseKind, Array<string | null>>();
  for (const [kind, sql] of [...SETUPS.filter(([kind]) => kind !== "assignmentRule" && kind !== "leadSource"), ...MORE]) {
    const rows = await query<{ name: string | null; pieces: string[] }>(
      `select name, array(select m[1] from regexp_matches(text, $3, 'gi') m) as pieces from (${sql}) s where $2::text is not null and position('source' in lower(text)) > 0 and position($4 in lower(text)) > 0 order by name nulls last`,
      [user.tenantId, user.id, PIECES, JSON.stringify(key).slice(1, -1)], tx);
    for (const row of rows) if (row.pieces.some((piece) => pieceNamesSource(piece, key))) found.set(kind, [...(found.get(kind) ?? []), row.name]);
  }
  return usedBy(found);
}
