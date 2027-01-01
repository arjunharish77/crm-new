import { randomUUID } from "crypto";
import { execute, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { createAuditLog, leadStatusNames } from "@/lib/server/crm";
import { hiddenFieldsOf, maskCaseForUser, maskLinkedLead, maskLinkedOpportunity } from "@/lib/server/record-privacy";
import { phonePartsOfStored } from "@/lib/phone";
import { PHONE_REVIEW_REASON } from "@/lib/phone-normalization";
import { stripPhoneParts } from "@/lib/repositories/leads-postgres";

type TenantUser = {
  id: string;
  tenantId: string | null;
  role?: { permissions?: any } | string | null;
  isPlatformAdmin?: boolean;
};

type EntityType = "LEAD" | "OPPORTUNITY" | "CASE";
type RuleType = "EXACT_EMAIL" | "EXACT_PHONE" | "FUZZY_NAME" | "SAME_REQUESTER_EMAIL_OPEN";

const RULE_COLUMNS = 'id, "tenantId", "entityType", "ruleType", threshold, "isActive", "createdBy", "createdAt", "updatedAt"';
const MATCH_COLUMNS =
  'id, "tenantId", "entityType", "recordIds", "matchedRuleType", "matchScore", status, "dismissedBy", "dismissedAt", "resolvedMergeAuditId", "createdAt", "updatedAt"';
const AUDIT_COLUMNS =
  'id, "tenantId", "entityType", "survivorId", "loserId", "loserSnapshot", "survivorSnapshotBefore", "fieldChoices", "repointedRows", "mergedBy", "unmergedAt", "unmergedBy", "createdAt"';

// Only rule types that are actually meaningful for the entity type are ever auto-provisioned --
// Opportunity has no email/phone columns at all (OPPORTUNITY_COLUMNS confirmed:
// id/leadId/opportunityTypeId/stageId/title/amount/...), so EXACT_EMAIL/EXACT_PHONE could never
// produce a match for it and are never created for that entity type (see
// ensureDefaultDedupeMatchRules below). There is no separate "create rule" operation -- the
// fixed set of rule rows is provisioned once per tenant+entityType, and the only mutation
// exposed is toggling isActive/threshold on one of those rows.
const DEFAULT_FUZZY_THRESHOLD = 0.85;

async function ensureDefaultDedupeMatchRules(tenantId: string, entityType: EntityType) {
  const existing = await query<{ ruleType: RuleType }>(
    `select "ruleType" from "DedupeMatchRule" where "tenantId" = $1 and "entityType" = $2`,
    [tenantId, entityType],
  );
  const existingTypes = new Set(existing.map((r) => r.ruleType));
  const now = new Date().toISOString();
  const defaults: Array<{ ruleType: RuleType; isActive: boolean; threshold: number | null }> =
    entityType === "LEAD"
      ? [
          { ruleType: "EXACT_EMAIL", isActive: true, threshold: null },
          { ruleType: "EXACT_PHONE", isActive: true, threshold: null },
          { ruleType: "FUZZY_NAME", isActive: false, threshold: DEFAULT_FUZZY_THRESHOLD },
        ]
      : entityType === "CASE"
        ? [{ ruleType: "SAME_REQUESTER_EMAIL_OPEN", isActive: true, threshold: null }]
        : [{ ruleType: "FUZZY_NAME", isActive: false, threshold: DEFAULT_FUZZY_THRESHOLD }];

  for (const def of defaults) {
    if (existingTypes.has(def.ruleType)) continue;
    await execute(
      `insert into "DedupeMatchRule" (id, "tenantId", "entityType", "ruleType", threshold, "isActive", "createdAt", "updatedAt")
       values ($1, $2, $3, $4, $5, $6, $7, $7)
       on conflict ("tenantId", "entityType", "ruleType") do nothing`,
      [randomUUID(), tenantId, entityType, def.ruleType, def.threshold, def.isActive, now],
    );
  }
}

export async function listDedupeMatchRulesForTenant(user: TenantUser) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await ensureDefaultDedupeMatchRules(user.tenantId, "LEAD");
  await ensureDefaultDedupeMatchRules(user.tenantId, "OPPORTUNITY");
  await ensureDefaultDedupeMatchRules(user.tenantId, "CASE");
  return query(`select ${RULE_COLUMNS} from "DedupeMatchRule" where "tenantId" = $1 order by "entityType", "ruleType"`, [user.tenantId]);
}

export async function updateDedupeMatchRuleForTenant(
  user: TenantUser,
  id: string,
  input: { isActive?: boolean; threshold?: number | null },
) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const patch: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  if (input.isActive !== undefined) patch.isActive = input.isActive;
  if (input.threshold !== undefined) {
    if (input.threshold !== null && (!Number.isFinite(input.threshold) || input.threshold <= 0 || input.threshold > 1)) {
      throw new Error("INVALID_THRESHOLD");
    }
    patch.threshold = input.threshold;
  }
  const columns = Object.keys(patch);
  const values = columns.map((c) => patch[c]);
  const assignments = columns.map((c, i) => `"${c}" = $${i + 1}`).join(", ");
  const row = await queryOne(
    `update "DedupeMatchRule" set ${assignments} where "tenantId" = $${columns.length + 1} and id = $${columns.length + 2} returning ${RULE_COLUMNS}`,
    [...values, user.tenantId, id],
  );
  if (!row) throw new Error("DEDUPE_MATCH_RULE_NOT_FOUND");
  return row;
}

// Pure Levenshtein edit distance -- no fuzzy-matching library exists anywhere in this codebase
// (confirmed by audit) and no Postgres trigram extension usage precedent either, so this is a
// small, dependency-free implementation rather than adding a new package for one function.
function levenshteinDistance(a: string, b: string) {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let previousRow = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 0; i < a.length; i++) {
    const currentRow = [i + 1];
    for (let j = 0; j < b.length; j++) {
      const insertCost = currentRow[j] + 1;
      const deleteCost = previousRow[j + 1] + 1;
      const substituteCost = previousRow[j] + (a[i] === b[j] ? 0 : 1);
      currentRow.push(Math.min(insertCost, deleteCost, substituteCost));
    }
    previousRow = currentRow;
  }
  return previousRow[b.length];
}

function textSimilarity(a: string, b: string) {
  const left = a.trim().toLowerCase();
  const right = b.trim().toLowerCase();
  if (!left || !right) return 0;
  const maxLen = Math.max(left.length, right.length);
  if (maxLen === 0) return 1;
  return 1 - levenshteinDistance(left, right) / maxLen;
}

function normalizeEmail(value: unknown) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed || null;
}

function normalizePhone(value: unknown) {
  if (typeof value !== "string") return null;
  const digits = value.replace(/\D/g, "");
  return digits.length >= 7 ? digits : null;
}

function sortedIds(ids: string[]) {
  return [...new Set(ids)].sort();
}

/** False when this group of records was in the queue already (waiting, merged or dismissed). */
async function addDedupeMatch(tenantId: string, entityType: EntityType, recordIds: string[], ruleType: RuleType, matchScore: number | null): Promise<boolean> {
  const ids = sortedIds(recordIds);
  if (ids.length < 2) return false;
  const now = new Date().toISOString();
  return Boolean(await queryOne<{ id: string }>(
    `insert into "DedupeMatch" (id, "tenantId", "entityType", "recordIds", "matchedRuleType", "matchScore", status, "createdAt", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, 'PENDING', $7, $7)
     on conflict ("tenantId", "entityType", "recordIds") do nothing returning id`,
    [randomUUID(), tenantId, entityType, ids, ruleType, matchScore, now],
  ));
}

// "Same company" says nothing when the company is a word people type to get past the field.
const NO_COMPANY = ["na", "n/a", "n.a", "n.a.", "nil", "none", "null", "no", "not applicable", "self", "student", "-", "--", ".", "0", "test"];
/** Up to here everybody in a group is compared with everybody; in a bigger group only names next to each other in the alphabet. */
const WHOLE_GROUP = 100;
const NEIGHBOURS = 10;
const SCAN_PAGE = 20_000;
const SCAN_MS = 20_000;

type NameRow = { id: string; group: string; name: string };

/** The names to compare, a page at a time, group by group and then in the order of the alphabet. */
const NAME_PAGES: Record<"LEAD" | "OPPORTUNITY", string> = {
  // Leads are compared inside one company, opportunities inside one lead (a form sent twice).
  LEAD: `select id, name, lower(trim(company)) as "group" from (
      select id, name, company, count(*) over (partition by lower(trim(company))) as size from "Lead"
       where "tenantId" = $1 and "mergedIntoId" is null and company is not null and trim(company) <> '' and name is not null and lower(trim(company)) <> all($2::text[])
    ) l where size > 1 order by lower(trim(company)) collate "C", lower(trim(name)) collate "C", id limit $3 offset $4`,
  OPPORTUNITY: `select id, title as name, "leadId" as "group" from (
      select id, title, "leadId", count(*) over (partition by "leadId") as size from "Opportunity"
       where "tenantId" = $1 and "mergedIntoId" is null and title is not null and not ("leadId" = any($2::text[]))
    ) o where size > 1 order by "leadId" collate "C", lower(trim(title)) collate "C", id limit $3 offset $4`,
};

/** Pairs with almost the same name. Gives the server a turn every few milliseconds, so nobody waits for a scan. */
async function* similarNames(tenantId: string, entityType: "LEAD" | "OPPORTUNITY", threshold: number, until: number, from: number): AsyncGenerator<{ ids: [string, string]; score: number; at: number } | { ids: null; at: number }> {
  let before: NameRow[] = [];
  let size = 0;
  let turn = Date.now();
  for (let offset = from; ; offset += SCAN_PAGE) {
    const rows = await query<NameRow>(NAME_PAGES[entityType], [tenantId, entityType === "LEAD" ? NO_COMPANY : [], SCAN_PAGE, offset]);
    for (const [index, row] of rows.entries()) {
      if (before[0]?.group !== row.group) { before = []; size = 0; }
      const near = size < WHOLE_GROUP ? before : before.slice(-NEIGHBOURS);
      for (const other of near) {
        // Names this different in length can't be close enough, whatever they say.
        const lengths = [row.name.trim().length, other.name.trim().length];
        if (Math.min(...lengths) / Math.max(...lengths, 1) < threshold) continue;
        const score = textSimilarity(other.name, row.name);
        if (score >= threshold) yield { ids: [other.id, row.id], score, at: offset + index };
      }
      before.push(row);
      if (before.length > WHOLE_GROUP) before.shift();
      size++;
      const now = Date.now();
      if (now - turn > 15) {
        // However slow the server is, every scan gets further than the one before.
        if (now > until && offset + index > from + 2 * WHOLE_GROUP) { yield { ids: null, at: offset + index }; return; }
        await new Promise((resolve) => setImmediate(resolve));
        turn = Date.now();
      }
    }
    if (rows.length < SCAN_PAGE) return;
  }
}

/** The records that share an exact value, one row per group that isn't in the queue yet. */
const EXACT_GROUPS: Partial<Record<RuleType, { entityType: EntityType; sql: string }>> = {
  EXACT_EMAIL: {
    entityType: "LEAD",
    sql: `select array_agg(id order by id collate "C") as ids from "Lead"
         where "tenantId" = $1 and "mergedIntoId" is null and email is not null and trim(email) <> ''
         group by lower(trim(email))`,
  },
  EXACT_PHONE: {
    entityType: "LEAD",
    sql: `select array_agg(id order by id collate "C") as ids from "Lead"
         where "tenantId" = $1 and "mergedIntoId" is null and phone is not null and "phoneReviewReason" is null and length(regexp_replace(phone, '\\D', '', 'g')) >= 7
         group by regexp_replace(phone, '\\D', '', 'g')`,
  },
  // Two still-open cases from the same requester email (checklist Module 11 item 18), such as a customer who
  // wrote twice about one thing. Closed cases are a customer's normal history, so they never count.
  SAME_REQUESTER_EMAIL_OPEN: {
    entityType: "CASE",
    sql: `select array_agg(c.id order by c.id collate "C") as ids
         from "Case" c join "CaseStatus" s on s."tenantId" = c."tenantId" and s.id = c."statusId"
         where c."tenantId" = $1 and c."mergedIntoId" is null and s."isClosedStatus" = false
           and c."requesterEmail" is not null and trim(c."requesterEmail") <> ''
         group by lower(trim(c."requesterEmail"))`,
  },
};

// Looks for possible duplicates with the match rules that are on, and puts each new group in the queue once: a
// group that was merged or dismissed never comes back. It stops at `limit` new groups or after 20 seconds;
// `more` then says that another scan will find the rest, and `next`, given back as `from`, lets it go on where
// this one stopped instead of reading the same names again. A place in the list, so it says nothing about anybody.
export async function runDedupeScanForTenant(user: TenantUser, entityType: EntityType, limit = 500, { from = 0, ms = SCAN_MS }: { from?: number; ms?: number } = {}): Promise<{ candidatesFound: number; more: boolean; next?: number }> {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const tenantId = user.tenantId;
  const rules = await query<{ ruleType: RuleType; threshold: number | null }>(
    `select "ruleType", threshold from "DedupeMatchRule" where "tenantId" = $1 and "entityType" = $2 and "isActive" = true`,
    [tenantId, entityType],
  );
  const until = Date.now() + ms;
  let found = 0;

  for (const rule of rules) {
    const exact = EXACT_GROUPS[rule.ruleType];
    if (exact && exact.entityType === entityType) {
      const groups = await query<{ ids: string[] }>(
        `select ids from (${exact.sql} having count(*) > 1) g
         where not exists (select 1 from "DedupeMatch" m where m."tenantId" = $1 and m."entityType" = $2 and m."recordIds" = g.ids) limit $3`,
        [tenantId, entityType, limit - found + 1],
      );
      for (const group of groups) {
        if (found >= limit) return { candidatesFound: found, more: true };
        if (await addDedupeMatch(tenantId, entityType, group.ids, rule.ruleType, 1)) found++;
      }
    }
    if (rule.ruleType === "FUZZY_NAME" && entityType !== "CASE") {
      const queued = await query<{ pair: string }>(`select array_to_string("recordIds", ',') as pair from "DedupeMatch" where "tenantId" = $1 and "entityType" = $2 and cardinality("recordIds") = 2`, [tenantId, entityType]);
      const known = new Set(queued.map((row) => row.pair));
      for await (const pair of similarNames(tenantId, entityType, rule.threshold ?? DEFAULT_FUZZY_THRESHOLD, until, from)) {
        if (pair.ids && known.has(sortedIds(pair.ids).join(","))) continue;
        // The next scan starts a little before this name, so it still meets the ones just above it.
        if (!pair.ids || found >= limit) return { candidatesFound: found, more: true, next: Math.max(from, pair.at - WHOLE_GROUP) };
        if (await addDedupeMatch(tenantId, entityType, pair.ids, "FUZZY_NAME", pair.score)) found++;
      }
    }
  }
  return { candidatesFound: found, more: false };
}

/** A record as this person may see it: the hidden fields of its lead, opportunity or case emptied. */
function shownRecord(user: TenantUser, entityType: EntityType, row: any) {
  return entityType === "LEAD" ? maskLinkedLead(user as any, row) : entityType === "OPPORTUNITY" ? maskLinkedOpportunity(user as any, row) : maskCaseForUser(user as any, row);
}

export async function listDedupeMatchesForTenant(user: TenantUser, entityType: EntityType, status: "PENDING" | "MERGED" | "DISMISSED" = "PENDING") {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const matches = await query<any>(
    `select ${MATCH_COLUMNS} from "DedupeMatch" where "tenantId" = $1 and "entityType" = $2 and status = $3 order by "createdAt" desc limit 200`,
    [user.tenantId, entityType, status],
  );

  const allIds = [...new Set(matches.flatMap((m: any) => m.recordIds as string[]))];
  if (allIds.length === 0) return matches.map((m: any) => ({ ...m, records: [] }));

  const recordRows =
    entityType === "LEAD"
      ? await query<any>(`select id, name, email, phone, company, "createdAt" from "Lead" where "tenantId" = $1 and id = any($2::text[])`, [user.tenantId, allIds])
      : entityType === "OPPORTUNITY"
        ? await query<any>(`select id, title, amount, "leadId", "opportunityTypeId", "createdAt" from "Opportunity" where "tenantId" = $1 and id = any($2::text[])`, [user.tenantId, allIds])
        : await query<any>(`select id, "caseNumber", subject, "requesterEmail", "statusId", "createdAt" from "Case" where "tenantId" = $1 and id = any($2::text[])`, [user.tenantId, allIds]);
  const byId = new Map(recordRows.map((r: any) => [r.id, shownRecord(user, entityType, r)]));

  return matches.map((m: any) => ({ ...m, records: (m.recordIds as string[]).map((id) => byId.get(id)).filter(Boolean) }));
}

/** Two records someone picked themselves, put up for merging. `created`: it wasn't waiting for review already. */
export async function createManualDedupeMatchForTenant(user: TenantUser, entityType: "LEAD" | "OPPORTUNITY", recordIds: string[]): Promise<{ id: string; created: boolean }> {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const ids = sortedIds(recordIds);
  if (ids.length !== 2) throw new Error("SURVIVOR_NOT_IN_MATCH");
  const found = await query<{ id: string }>(`select id from "${mergeTableForEntityType(entityType)}" where "tenantId" = $1 and id = any($2::text[]) and "mergedIntoId" is null`, [user.tenantId, ids]);
  if (found.length !== 2) throw new Error("RECORD_NOT_FOUND");
  const now = new Date().toISOString();
  const row = await queryOne<{ id: string }>(
    `insert into "DedupeMatch" (id, "tenantId", "entityType", "recordIds", "matchedRuleType", "matchScore", status, "createdAt", "updatedAt")
     values ($1, $2, $3, $4, 'MANUAL', null, 'PENDING', $5, $5)
     on conflict ("tenantId", "entityType", "recordIds") do update set status = 'PENDING', "dismissedBy" = null, "dismissedAt" = null, "updatedAt" = excluded."updatedAt"
       where "DedupeMatch".status <> 'PENDING'
     returning id`,
    [randomUUID(), user.tenantId, entityType, ids, now],
  );
  if (row) return { id: row.id, created: true };
  const waiting = await queryOne<{ id: string }>(`select id from "DedupeMatch" where "tenantId" = $1 and "entityType" = $2 and "recordIds" = $3::text[]`, [user.tenantId, entityType, ids]);
  if (!waiting) throw new Error("RECORD_NOT_FOUND");
  return { id: waiting.id, created: false };
}

export async function dismissDedupeMatchForTenant(user: TenantUser, matchId: string) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const now = new Date().toISOString();
  const row = await queryOne(
    `update "DedupeMatch" set status = 'DISMISSED', "dismissedBy" = $1, "dismissedAt" = $2, "updatedAt" = $2
     where "tenantId" = $3 and id = $4 and status = 'PENDING'
     returning ${MATCH_COLUMNS}`,
    [user.id, now, user.tenantId, matchId],
  );
  if (!row) throw new Error("DEDUPE_MATCH_NOT_PENDING");
  return row;
}

// The child tables repointed on merge, per entity type -- see migration 0057's header comment
// for exactly which tables were deliberately left untouched (append-only ledgers, AuditLog,
// AssignmentLog, AutomationExecution/Queue). CustomFieldValue is handled below, conflict-aware
// (voice bot plan, custom fields on leads and opportunities, 2026-10-27).
const REPOINT_TARGETS: Record<EntityType, Array<{ table: string; column: string; entityTypeColumn?: string; entityTypeValue?: string; cast?: string; /** Rows that stay with the record that goes: the kept one has its own. `$1` is the kept record. */ unless?: string }>> = {
  CASE: [
    { table: "CaseComment", column: "caseId" },
    { table: "CaseAssignmentLog", column: "caseId" },
    { table: "Task", column: "caseId" },
    { table: "CaseInboundMessage", column: "caseId" },
    { table: "CaseAttachment", column: "caseId" },
    { table: "CaseSurveyResponse", column: "caseId" },
  ],
  LEAD: [
    { table: "Opportunity", column: "leadId" },
    { table: "Activity", column: "leadId" },
    { table: "Task", column: "leadId" },
    { table: "FormSubmission", column: "leadId" },
    { table: "Note", column: "entityId", entityTypeColumn: "entityType", entityTypeValue: "LEAD" },
    { table: "FileObject", column: "entityId", entityTypeColumn: "entityType", entityTypeValue: "LEAD" },
    { table: "EmailLog", column: "entityId", entityTypeColumn: "entityType", entityTypeValue: "LEAD" },
    { table: "CommunicationOutbox", column: "entityId", entityTypeColumn: "entityType", entityTypeValue: "LEAD" },
    { table: "TelephonyCallLog", column: "leadId", cast: "uuid" },
    // A disposition follows its lead like the call it belongs to: left behind, its promised callback
    // could never be kept and the reports would call it missed for ever.
    { table: "CallDisposition", column: "leadId" },
    { table: "WhatsAppConversation", column: "leadId" },
    { table: "PortalAccount", column: "leadId" },
    { table: "PortalSubmission", column: "leadId" },
    { table: "CaptureEvent", column: "leadId" },
    { table: "Booking", column: "leadId" },
    { table: "BookingLink", column: "leadId" },
    // One lead waits for one first call: a second open one stays behind, and the worker ends it.
    { table: "FirstCall", column: "leadId", unless: `t."endedAt" is null and exists (select 1 from "FirstCall" k where k."tenantId" = t."tenantId" and k."leadId" = $1 and k."endedAt" is null)` },
    { table: "HeldContact", column: "leadId" },
    { table: "FirstCallOffer", column: "leadId", unless: `not exists (select 1 from "FirstCall" k where k.id = t."firstCallId" and k."leadId" = $1)` },
    { table: "AdResult", column: "leadId", unless: `exists (select 1 from "AdResult" k where k."planId" = t."planId" and k."leadId" = $1 and k."resultKey" = t."resultKey")` },
  ],
  OPPORTUNITY: [
    { table: "Activity", column: "opportunityId" },
    { table: "Task", column: "opportunityId" },
    { table: "OpportunityStageHistory", column: "opportunityId" },
    { table: "FileObject", column: "entityId", entityTypeColumn: "entityType", entityTypeValue: "OPPORTUNITY" },
    { table: "EmailLog", column: "entityId", entityTypeColumn: "entityType", entityTypeValue: "OPPORTUNITY" },
    { table: "CommunicationOutbox", column: "entityId", entityTypeColumn: "entityType", entityTypeValue: "OPPORTUNITY" },
    { table: "TelephonyCallLog", column: "opportunityId", cast: "uuid" },
    { table: "CallDisposition", column: "opportunityId" },
    { table: "PortalSubmission", column: "opportunityId" },
    { table: "CaptureEvent", column: "opportunityId" },
    { table: "Booking", column: "opportunityId" },
    { table: "BookingLink", column: "opportunityId" },
    { table: "FirstCall", column: "opportunityId" },
    { table: "HeldContact", column: "opportunityId" },
    { table: "AdResult", column: "opportunityId" },
  ],
};

// How far a person has got in a call campaign, from nobody called them yet to never call them.
const CAMPAIGN_PROGRESS = ["PENDING", "QUEUED", "EXHAUSTED", "COMPLETED", "CALLBACK_SCHEDULED", "DO_NOT_CALL"];
const CAMPAIGN_MEMBER_COLUMNS = ["id", "tenantId", "campaignId", "leadId", "opportunityId", "status", "attempts", "lastAttemptAt", "nextEligibleAt", "createdAt", "updatedAt"].map((name) => `"${name}"`).join(", ");

/**
 * Call campaigns: the kept record takes the other one's place. In a campaign both are in, one place stays, the one
 * that has got further (a promised callback or "do not call" is never lost, and somebody already called isn't called
 * again); the kept record's own when they are equal. The place that goes is saved whole, so undoing the merge gives
 * it back; a voice bot's call that still waits for it is withdrawn, as when somebody leaves a campaign.
 */
async function moveCampaignPlaces(tx: Queryable, tenantId: string, column: "leadId" | "opportunityId", survivorId: string, loserId: string) {
  const places = (await query<{ row: Record<string, any> }>(
    `select to_jsonb(m) as row from "CallCampaignMember" m where m."tenantId" = $1 and m."${column}" = any($2::text[]) order by m.id for update`, [tenantId, [survivorId, loserId]], tx)).map(({ row }) => row);
  let removed = places.filter((place) => place[column] === loserId).flatMap((theirs) => {
    const own = places.find((place) => place[column] === survivorId && place.campaignId === theirs.campaignId);
    return !own ? [] : CAMPAIGN_PROGRESS.indexOf(theirs.status) > CAMPAIGN_PROGRESS.indexOf(own.status) ? [own] : [theirs];
  });
  if (removed.length) {
    const withdrawn = new Set((await query<{ id: string }>(
      `update "VoiceBotCall" set status = 'CANCELLED', "blockedReason" = 'CAMPAIGN_STOPPED', "updatedAt" = now() where "tenantId" = $1 and "campaignMemberId" = any($2::text[]) and status = 'QUEUED' returning "campaignMemberId" as id`,
      [tenantId, removed.map((place) => place.id)], tx)).map((row) => row.id));
    removed = removed.map((place) => (withdrawn.has(place.id) ? { ...place, status: "PENDING" } : place));
    await execute(`delete from "CallCampaignMember" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, removed.map((place) => place.id)], tx);
  }
  const moved = await query<{ id: string }>(`update "CallCampaignMember" set "${column}" = $1 where "tenantId" = $3 and "${column}" = $2 returning id`, [survivorId, loserId, tenantId], tx);
  return { ids: moved.map((row) => row.id), removed };
}

async function repointChildRows(tx: Queryable, tenantId: string, entityType: EntityType, survivorId: string, loserId: string) {
  const repointed: Array<{ table: string; column: string; ids: string[] }> = [];

  for (const target of REPOINT_TARGETS[entityType]) {
    const castedSurvivor = target.cast ? `$1::${target.cast}` : "$1";
    const castedLoser = target.cast ? `$2::${target.cast}` : "$2";
    const params = [survivorId, loserId, tenantId];
    let entityFilter = "";
    if (target.entityTypeColumn) {
      params.push(target.entityTypeValue!);
      entityFilter = ` and "${target.entityTypeColumn}" = $${params.length}`;
    }
    const rows = await query<{ id: string }>(
      `update "${target.table}" t set "${target.column}" = ${castedSurvivor}
       where "tenantId" = $3 and "${target.column}" = ${castedLoser}${entityFilter}${target.unless ? ` and not (${target.unless})` : ""}
       returning id`,
      params,
      tx,
    );
    if (rows.length > 0) repointed.push({ table: target.table, column: target.column, ids: rows.map((r) => r.id) });
  }

  // LeadListMember/RecordScore both carry a real uniqueness constraint the survivor may
  // already satisfy -- a blind repoint UPDATE would throw a duplicate-key violation, so these
  // two are conflict-aware: keep the survivor's existing row where one exists, drop the
  // loser's, otherwise repoint. Deleted (not moved) rows are recorded distinctly so unmerge
  // can be honest about what's NOT recoverable, rather than silently under-reporting them
  // as "repointed".
  const deleted: Array<{ table: string; column: string; ids: string[] }> = [];

  if (entityType === "LEAD") {
    const movable = await query<{ id: string }>(
      `update "LeadListMember" m set "leadId" = $1
       where m."tenantId" = $3 and m."leadId" = $2
         and not exists (select 1 from "LeadListMember" x where x."tenantId" = $3 and x."listId" = m."listId" and x."leadId" = $1)
       returning id`,
      [survivorId, loserId, tenantId],
      tx,
    );
    if (movable.length > 0) repointed.push({ table: "LeadListMember", column: "leadId", ids: movable.map((r) => r.id) });
    const droppedDupes = await query<{ id: string }>(
      `delete from "LeadListMember" where "tenantId" = $2 and "leadId" = $1 returning id`,
      [loserId, tenantId],
      tx,
    );
    if (droppedDupes.length > 0) deleted.push({ table: "LeadListMember", column: "leadId", ids: droppedDupes.map((r) => r.id) });
  }

  const scoreMovable = await query<{ id: string }>(
    `update "RecordScore" set "recordId" = $1
     where "tenantId" = $3 and "recordType" = $4 and "recordId" = $2
       and not exists (select 1 from "RecordScore" x where x."tenantId" = $3 and x."recordType" = $4 and x."recordId" = $1)
     returning id`,
    [survivorId, loserId, tenantId, entityType],
    tx,
  );
  if (scoreMovable.length > 0) repointed.push({ table: "RecordScore", column: "recordId", ids: scoreMovable.map((r) => r.id) });
  const scoreDropped = await query<{ id: string }>(
    `delete from "RecordScore" where "tenantId" = $2 and "recordType" = $3 and "recordId" = $1 returning id`,
    [loserId, tenantId, entityType],
    tx,
  );
  if (scoreDropped.length > 0) deleted.push({ table: "RecordScore", column: "recordId", ids: scoreDropped.map((r) => r.id) });

  // Custom field values: the survivor keeps its own; a field only the merged-away record had a
  // value for moves over (CustomFieldValue is unique per record and field). Recorded as
  // repointed, so unmerging moves them back. Their own time stays: it says whether somebody changed them after a merge.
  if (entityType === "LEAD" || entityType === "OPPORTUNITY") {
    const valuesMoved = await query<{ id: string }>(
      `update "CustomFieldValue" v set "recordId" = $1
       where v."tenantId" = $3 and v."recordId" = $2
         and not exists (select 1 from "CustomFieldValue" x where x."tenantId" = $3 and x."recordId" = $1 and x."fieldDefinitionId" = v."fieldDefinitionId")
       returning id`,
      [survivorId, loserId, tenantId],
      tx,
    );
    if (valuesMoved.length > 0) repointed.push({ table: "CustomFieldValue", column: "recordId", ids: valuesMoved.map((r) => r.id) });
  }

  // RecordScoreHistory has no such uniqueness constraint -- every row just moves.
  const historyMoved = await query<{ id: string }>(
    `update "RecordScoreHistory" set "recordId" = $1 where "tenantId" = $3 and "recordType" = $4 and "recordId" = $2 returning id`,
    [survivorId, loserId, tenantId, entityType],
    tx,
  );
  if (historyMoved.length > 0) repointed.push({ table: "RecordScoreHistory", column: "recordId", ids: historyMoved.map((r) => r.id) });

  // Saved whole rather than only counted as gone, so that undoing the merge can put them back.
  let removed: Array<Record<string, any>> = [];
  if (entityType !== "CASE") {
    const column = entityType === "LEAD" ? "leadId" : "opportunityId";
    const places = await moveCampaignPlaces(tx, tenantId, column, survivorId, loserId);
    if (places.ids.length > 0) repointed.push({ table: "CallCampaignMember", column, ids: places.ids });
    removed = places.removed;
  }

  return { repointed, deleted, removed };
}

const isEmpty = (value: unknown) => value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0);

/** Whether a field holds the same in both, also when one side was read back from a merge record, where a time is text. */
function sameValue(field: string, one: unknown, other: unknown) {
  const plain = (value: unknown) => JSON.stringify(isEmpty(value) ? null : field === "amount" ? Number(value) : field === "expectedCloseDate" ? new Date(value as string).getTime() : value);
  return plain(one) === plain(other);
}

/** Which record's value each field takes unless the person chooses: the newer record's, or the other's where the newer has none. */
function suggestedSources(survivor: Record<string, any>, loser: Record<string, any>, fields: string[]): Record<string, string> {
  const survivorIsNewer = new Date(survivor.updatedAt).getTime() >= new Date(loser.updatedAt).getTime();
  const [primary, secondary] = survivorIsNewer ? [survivor, loser] : [loser, survivor];
  return Object.fromEntries(fields.map((field) => [field, isEmpty(primary[field]) && !isEmpty(secondary[field]) ? secondary.id : primary.id]));
}

/** Fields nobody can choose: a stage belongs to one opportunity type, so with two types the kept record keeps its own. */
function fixedFields(entityType: EntityType, survivor: Record<string, any>, loser: Record<string, any>): string[] {
  return entityType === "OPPORTUNITY" && survivor.opportunityTypeId !== loser.opportunityTypeId ? ["stageId"] : [];
}

/** Fields hidden from this person on either record; the merge's own choice stands for them. */
function hiddenMergeFields(user: TenantUser, entityType: EntityType, records: Record<string, any>[], fields: string[]): Set<string> {
  const named = entityType === "CASE" ? [] : records.flatMap((record) => hiddenFieldsOf(user as any, entityType === "LEAD" ? "leads" : "opportunities", entityType === "LEAD" ? null : record.opportunityTypeId ?? null));
  const emptied = records.flatMap((record) => { const shown = shownRecord(user, entityType, record); return fields.filter((field) => !isEmpty(record[field]) && isEmpty(shown[field])); });
  return new Set([...named, ...emptied]);
}

const LEAD_MERGE_FIELDS = ["name", "email", "phone", "company", "source", "status", "ownerId", "tags"];

// The parts and the "needs review" mark are always written with the phone and never offered on the merge screen.
// A phone that splits into parts is stored as E.164 so the three columns agree; a legacy value
// that does not (flagged for review) keeps its text with both parts empty.
// The review mark goes with the number: a kept number that can't be dialled is marked (with the
// reason its own lead had, when it had one), so the lead shows on the phone review page and nothing
// tries to call or message it; a good number never keeps the other lead's mark.
function leadPhoneWriteFor(phone: unknown, reviewReasonOfItsLead?: unknown) {
  const parts = phonePartsOfStored(phone);
  if (parts) return { phone: `+${parts.phoneCountryCode}${parts.phoneNational}`, ...parts, phoneReviewReason: null };
  const unreadable = typeof phone === "string" && phone.trim() !== "";
  return { phone, phoneCountryCode: null, phoneNational: null, phoneReviewReason: unreadable ? (typeof reviewReasonOfItsLead === "string" && reviewReasonOfItsLead ? reviewReasonOfItsLead : PHONE_REVIEW_REASON) : null };
}
const OPPORTUNITY_MERGE_FIELDS = ["title", "amount", "expectedCloseDate", "priority", "ownerId", "stageId", "tags"];
const CASE_MERGE_FIELDS = [
  "subject", "description", "typeId", "statusId", "priorityId", "queueId", "ownerId",
  "requesterName", "requesterEmail", "requesterPhone", "relatedLeadId", "relatedOpportunityId", "relatedPartnerId",
];

function mergeTableForEntityType(entityType: EntityType) {
  return entityType === "LEAD" ? "Lead" : entityType === "OPPORTUNITY" ? "Opportunity" : "Case";
}

function mergeFieldsForEntityType(entityType: EntityType) {
  return entityType === "LEAD" ? LEAD_MERGE_FIELDS : entityType === "OPPORTUNITY" ? OPPORTUNITY_MERGE_FIELDS : CASE_MERGE_FIELDS;
}

const MERGE_FIELD_LABELS: Record<string, string> = {
  name: "Name", email: "Email", phone: "Phone", company: "Company", source: "Source", status: "Status", ownerId: "Owner", tags: "Tags",
  title: "Name", amount: "Amount", expectedCloseDate: "Expected close", priority: "Priority", stageId: "Stage",
  subject: "Subject", description: "Description", typeId: "Type", statusId: "Status", priorityId: "Priority", queueId: "Queue",
  requesterName: "Requester", requesterEmail: "Requester email", requesterPhone: "Requester phone",
  relatedLeadId: "Linked lead", relatedOpportunityId: "Linked opportunity", relatedPartnerId: "Linked partner",
};
// The tables behind the ids a merge can choose between.
const MERGE_NAME_TABLES: Record<string, { table: string; name: string }> = {
  ownerId: { table: "User", name: `coalesce(nullif(btrim(name), ''), email)` }, relatedPartnerId: { table: "User", name: `coalesce(nullif(btrim(name), ''), email)` },
  stageId: { table: "StageDefinition", name: "name" }, typeId: { table: "CaseType", name: "name" }, statusId: { table: "CaseStatus", name: "name" }, priorityId: { table: "CasePriority", name: "name" }, queueId: { table: "CaseQueue", name: "name" },
  relatedLeadId: { table: "Lead", name: "name" }, relatedOpportunityId: { table: "Opportunity", name: "title" },
};
const LINKED_LABELS: Record<string, [one: string, many: string]> = {
  Opportunity: ["opportunity", "opportunities"], Activity: ["activity", "activities"], Task: ["task", "tasks"], FormSubmission: ["form submission", "form submissions"], Note: ["note", "notes"], FileObject: ["file", "files"],
  EmailLog: ["email", "emails"], TelephonyCallLog: ["call", "calls"], WhatsAppConversation: ["WhatsApp chat", "WhatsApp chats"], Booking: ["booking", "bookings"], PortalSubmission: ["portal submission", "portal submissions"], CaseComment: ["comment", "comments"], CaseAttachment: ["attachment", "attachments"],
};

export type MergeComparison = {
  entityType: EntityType;
  records: Array<{ id: string; label: string; createdAt: string; updatedAt: string }>;
  /** Only fields with a different value. `keep` is the suggested record; a fixed or hidden field can't be chosen. */
  fields: Array<{ key: string; label: string; values: Record<string, string | number | null>; keep: string; fixed: boolean; hidden: boolean }>;
  sameFields: string[];
  /** What moves from the other record to the kept one. */
  moves: string[];
};

/** Two records of a match side by side, before they are merged: what this person may see of them. */
export async function compareDedupeMatchForTenant(user: TenantUser, input: { matchId: string; survivorId: string; loserId: string }): Promise<MergeComparison> {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const match = await queryOne<any>(`select ${MATCH_COLUMNS} from "DedupeMatch" where "tenantId" = $1 and id = $2 and status = 'PENDING' limit 1`, [user.tenantId, input.matchId]);
  if (!match) throw new Error("DEDUPE_MATCH_NOT_PENDING");
  if (input.survivorId === input.loserId || ![input.survivorId, input.loserId].every((id) => match.recordIds.includes(id))) throw new Error("SURVIVOR_NOT_IN_MATCH");
  const entityType: EntityType = match.entityType;
  const rows = await query<any>(`select * from "${mergeTableForEntityType(entityType)}" where "tenantId" = $1 and id = any($2::text[]) and "mergedIntoId" is null`, [user.tenantId, [input.survivorId, input.loserId]]);
  const survivor = rows.find((row) => row.id === input.survivorId);
  const loser = rows.find((row) => row.id === input.loserId);
  if (!survivor || !loser) throw new Error("RECORD_NOT_FOUND");

  const records = [survivor, loser];
  const keys = mergeFieldsForEntityType(entityType);
  const hidden = hiddenMergeFields(user, entityType, records, keys);
  const fixed = fixedFields(entityType, survivor, loser);
  const suggested = suggestedSources(survivor, loser, keys);
  const shown = new Map(records.map((record) => [record.id, shownRecord(user, entityType, record)]));
  const text = (value: unknown) => JSON.stringify(isEmpty(value) ? null : value);
  const differing = keys.filter((key) => text(survivor[key]) !== text(loser[key]));

  const names = new Map<string, string>();
  for (const key of differing) {
    const from = MERGE_NAME_TABLES[key];
    const ids = records.map((record) => record[key]).filter(Boolean).map(String);
    if (!from || !ids.length || hidden.has(key)) continue;
    const found = await query<any>(`select id::text as id, ${from.name} as name${from.table === "Opportunity" ? ', "opportunityTypeId", title' : ""} from "${from.table}" where "tenantId" = $1 and id::text = any($2::text[])`, [user.tenantId, ids]);
    for (const row of found) {
      const visible = from.table === "Lead" ? maskLinkedLead(user as any, row).name : from.table === "Opportunity" ? maskLinkedOpportunity(user as any, row).title : row.name;
      names.set(`${key}:${row.id}`, visible || "Hidden");
    }
  }
  const statusName = entityType === "LEAD" && differing.includes("status") ? await leadStatusNames(user as any) : null;
  const display = (key: string, record: any): string | number | null => {
    const value = shown.get(record.id)?.[key];
    if (hidden.has(key) || isEmpty(value)) return null;
    if (MERGE_NAME_TABLES[key]) return names.get(`${key}:${value}`) ?? "No longer there";
    if (key === "status" && statusName) return statusName(String(value));
    if (Array.isArray(value)) return value.join(", ");
    return value instanceof Date ? value.toISOString() : typeof value === "number" ? value : String(value);
  };

  const counts = await Promise.all(REPOINT_TARGETS[entityType].filter((target) => LINKED_LABELS[target.table]).map(async (target) => {
    const row = await queryOne<{ count: number }>(
      `select count(*)::int as count from "${target.table}" where "tenantId" = $1 and "${target.column}" = $2${target.cast ? `::${target.cast}` : ""}${target.entityTypeColumn ? ` and "${target.entityTypeColumn}" = $3` : ""}`,
      [user.tenantId, input.loserId, ...(target.entityTypeColumn ? [target.entityTypeValue] : [])],
    );
    const count = Number(row?.count ?? 0);
    return count ? `${count} ${LINKED_LABELS[target.table][count === 1 ? 0 : 1]}` : "";
  }));

  const label = (record: any) => {
    const visible = shown.get(record.id);
    return entityType === "CASE" ? `Case #${record.caseNumber}` : (entityType === "LEAD" ? visible?.name : visible?.title) || "Hidden name";
  };
  return {
    entityType,
    records: records.map((record) => ({ id: record.id, label: label(record), createdAt: record.createdAt, updatedAt: record.updatedAt })),
    fields: differing.map((key) => ({
      key, label: MERGE_FIELD_LABELS[key] ?? key, values: Object.fromEntries(records.map((record) => [record.id, display(key, record)])),
      keep: fixed.includes(key) ? survivor.id : suggested[key], fixed: fixed.includes(key), hidden: hidden.has(key),
    })),
    sameFields: keys.filter((key) => !differing.includes(key) && !isEmpty(survivor[key])).map((key) => MERGE_FIELD_LABELS[key] ?? key),
    moves: counts.filter(Boolean),
  };
}

/** Both records of a merge, locked until the transaction ends. `onlyUnmerged`: not one that is merged away or in the recycle bin. Lowest id first, so two merges never wait for each other. */
async function lockMergePair(tx: Queryable, table: string, tenantId: string, ids: string[], onlyUnmerged: boolean) {
  const rows = await query<any>(`select * from "${table}" where "tenantId" = $1 and id = any($2::text[])${onlyUnmerged ? ` and "mergedIntoId" is null${table === "Case" ? "" : ' and "deletedAt" is null'}` : ""} order by id for update`, [tenantId, ids], tx);
  return (id: string) => rows.find((row) => row.id === id) ?? null;
}

// One transaction: everything of a merge is saved, or nothing is and the match still waits for review.
export async function mergeRecordsForTenant(
  user: TenantUser,
  // `keepFrom`: for each field, the id of the record whose value is kept.
  input: { matchId: string; survivorId: string; loserId?: string | null; keepFrom?: Record<string, string> },
) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const tenantId = user.tenantId;
  const { entityType, ...merged } = await withTransaction(user as any, async (tx) => {
    const now = new Date().toISOString();
    // Claims the match: a second press waits here, and then finds it merged.
    const match = await queryOne<any>(
      `update "DedupeMatch" set status = 'MERGED', "updatedAt" = $1
       where "tenantId" = $2 and id = $3 and status = 'PENDING'
       returning ${MATCH_COLUMNS}`,
      [now, tenantId, input.matchId],
      tx,
    );
    if (!match) throw new Error("DEDUPE_MATCH_NOT_PENDING");

    const recordIds: string[] = match.recordIds;
    if (!recordIds.includes(input.survivorId)) throw new Error("SURVIVOR_NOT_IN_MATCH");
    // v1 merges exactly one loser per confirmation -- a group of 3+ candidates is resolved by
    // merging pairs one at a time (each merge collapses the group by one), keeping the merge
    // logic itself (and its audit/unmerge story) simple and uniform regardless of group size.
    const loserId = recordIds.find((id) => id !== input.survivorId && (!input.loserId || id === input.loserId));
    if (!loserId) throw new Error("NO_LOSER_IN_MATCH");

    const entityType: EntityType = match.entityType;
    const table = mergeTableForEntityType(entityType);
    const columns = mergeFieldsForEntityType(entityType);
    const record = await lockMergePair(tx, table, tenantId, [input.survivorId, loserId], true);
    const survivor = record(input.survivorId), loser = record(loserId);
    if (!survivor || !loser) throw new Error("RECORD_NOT_FOUND");

    const hidden = hiddenMergeFields(user, entityType, [survivor, loser], columns);
    const fixed = fixedFields(entityType, survivor, loser);
    const suggested = suggestedSources(survivor, loser, columns);
    // Only what the kept record takes from the other one is written; the rest of it is left alone.
    const taken: Record<string, any> = {};
    for (const field of columns) {
      const chosen = hidden.has(field) ? undefined : input.keepFrom?.[field];
      const source = fixed.includes(field) ? survivor.id : chosen === survivor.id || chosen === loser.id ? chosen : suggested[field];
      if (source !== loser.id) continue;
      const write: Record<string, any> = field === "phone" ? leadPhoneWriteFor(loser.phone, loser.phoneReviewReason) : { [field]: loser[field] };
      if (!sameValue(field, write[field], survivor[field])) Object.assign(taken, write);
    }

    // First the other record goes, then the kept one is written: the workspace's own duplicate rules leave
    // merged-away records out, so they don't stop the kept record from taking the other one's phone.
    await execute(`update "${table}" set "mergedIntoId" = $1, "mergedAt" = $2, "updatedAt" = $2 where "tenantId" = $3 and id = $4`, [input.survivorId, now, tenantId, loserId], tx);
    const written = Object.keys(taken);
    const updatedSurvivor = await queryOne<any>(
      `update "${table}" set ${written.map((c, i) => `"${c}" = $${i + 1}, `).join("")}"updatedAt" = $${written.length + 1}
       where "tenantId" = $${written.length + 2} and id = $${written.length + 3}
       returning *`,
      [...written.map((c) => taken[c]), now, tenantId, input.survivorId],
      tx,
    );

    const { repointed, deleted, removed } = await repointChildRows(tx, tenantId, entityType, input.survivorId, loserId);

    // Owner decision 14 Dec 2026 (do-not-contact flags): a merge never drops an opt-out. Every flag the
    // merged-away lead had is set on the survivor (history row). Unmerge restores only the merge fields, so a
    // carried flag stays on (the safe direction; a team member can clear it).
    if (entityType === "LEAD" && ["doNotEmail", "doNotCall", "doNotSms", "doNotWhatsapp"].some((flag) => loser[flag] === true && survivor[flag] !== true)) {
      const { carryFlagsOnMerge } = await import("@/lib/server/contact-flags");
      const carried = await carryFlagsOnMerge(tx, tenantId, input.survivorId, loser, user.id);
      for (const flag of carried) if (updatedSurvivor) updatedSurvivor[flag] = true;
    }

    const mergeAuditId = randomUUID();
    await execute(
      `insert into "MergeAudit"
        (id, "tenantId", "entityType", "survivorId", "loserId", "loserSnapshot", "survivorSnapshotBefore", "fieldChoices", "repointedRows", "mergedBy", "createdAt")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [mergeAuditId, tenantId, entityType, input.survivorId, loserId, loser, survivor, taken, { repointed, deleted, removed }, user.id, now],
      tx,
    );
    await execute(`update "DedupeMatch" set "resolvedMergeAuditId" = $1 where "tenantId" = $2 and id = $3`, [mergeAuditId, tenantId, match.id], tx);
    await createAuditLog(user, "MERGE", entityType, input.survivorId, survivor, updatedSurvivor, { loserId, mergeAuditId }, tx);
    return { entityType, mergeAuditId, updatedSurvivor, repointed, deleted };
  });

  // Once the merge is saved; an automation never undoes it.
  if (entityType === "CASE") {
    const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
    await runAutomationsForEvent(user, "CASE_MERGED", "CASE", input.survivorId, merged.updatedSurvivor).catch(() => undefined);
  }

  // The raw row went to the audit log above; the response never carries the phone parts.
  return { mergeAuditId: merged.mergeAuditId, survivor: shownRecord(user, entityType, entityType === "LEAD" ? stripPhoneParts(merged.updatedSurvivor) : merged.updatedSurvivor), repointed: merged.repointed, deleted: merged.deleted };
}

/** Records the kept one was itself merged into later: what this merge moved may have gone on with it. */
async function mergedOnwards(tx: Queryable, table: string, tenantId: string, id: string): Promise<string[]> {
  return (await query<{ id: string }>(
    `with recursive onwards as (
       select r.id, r."mergedIntoId" from "${table}" r where r."tenantId" = $1 and r.id = $2
       union select r.id, r."mergedIntoId" from "${table}" r join onwards o on r.id = o."mergedIntoId" where r."tenantId" = $1
     ) select id from onwards`, [tenantId, id], tx)).map((row) => row.id);
}

// "Unmerge where feasible": the loser row was never deleted (soft merge), so restoring it to
// independent, visible, editable status is always possible -- clearing mergedIntoId and undoing
// what the merge did to the survivor. What's NOT always reversible: any
// LeadListMember/RecordScore row that was DROPPED (not moved) during the merge because the
// survivor already had one -- those are genuinely gone, and this function says so explicitly
// in its return value rather than silently pretending a full reversal happened. Every other
// repointed child row (Activities, Tasks, Notes, FileObjects, EmailLogs, CommunicationOutbox
// entries, Opportunity.leadId, TelephonyCallLog) DOES get moved back, using the exact row ids
// recorded in repointedRows at merge time -- a real, mechanical reversal, not a best-effort guess.
//
// Nothing anybody did since is undone with it (audit January 2027, INT-09): a field goes back only when the
// merge changed it and it still holds what the merge wrote; a linked row only when it is still where the merge
// put it. `kept` names the fields changed since, never their values. One transaction, like the merge.
export async function unmergeForTenant(user: TenantUser, mergeAuditId: string) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const tenantId = user.tenantId;
  return withTransaction(user as any, async (tx) => {
    // Locked: of two presses one undoes the merge, the other finds it undone.
    const audit = await queryOne<any>(`select ${AUDIT_COLUMNS} from "MergeAudit" where "tenantId" = $1 and id = $2 limit 1 for update`, [tenantId, mergeAuditId], tx);
    if (!audit) throw new Error("MERGE_AUDIT_NOT_FOUND");
    if (audit.unmergedAt) throw new Error("ALREADY_UNMERGED");

    const entityType: EntityType = audit.entityType;
    const table = mergeTableForEntityType(entityType);
    const now = new Date().toISOString();
    const record = await lockMergePair(tx, table, tenantId, [audit.survivorId, audit.loserId], false);
    const survivor = record(audit.survivorId);
    if (!record(audit.loserId)) throw new Error("RECORD_NOT_FOUND");

    // What the merge wrote: a record made before 1 Jan 2027 holds every merge field, a newer one only those that
    // changed. Either way a field the merge changed is one whose written value differs from the one before.
    const before = audit.survivorSnapshotBefore ?? {}, wrote = audit.fieldChoices ?? {};
    const restore: Record<string, any> = {};
    const kept: Array<{ key: string; label: string }> = [];
    for (const field of survivor ? mergeFieldsForEntityType(entityType) : []) {
      // The phone goes back with its parts and its review mark; older snapshots have no parts, so they are worked out.
      const back: Record<string, any> = field === "phone" ? leadPhoneWriteFor(before.phone, before.phoneReviewReason) : { [field]: before[field] ?? null };
      const merged = field in wrote ? wrote[field] : back[field];
      if (sameValue(field, survivor[field], back[field])) continue;
      if (sameValue(field, survivor[field], merged)) Object.assign(restore, back);
      else if (!sameValue(field, survivor[field], before[field])) kept.push({ key: field, label: MERGE_FIELD_LABELS[field] ?? field });
    }

    // The kept record first: under a duplicate rule it has to give the other one's phone back before that one returns.
    if (survivor) {
      const columns = Object.keys(restore);
      await execute(`update "${table}" set ${columns.map((c, i) => `"${c}" = $${i + 1}, `).join("")}"updatedAt" = $${columns.length + 1} where "tenantId" = $${columns.length + 2} and id = $${columns.length + 3}`,
        [...columns.map((c) => restore[c]), now, tenantId, audit.survivorId], tx);
    }
    await execute(`update "${table}" set "mergedIntoId" = null, "mergedAt" = null, "updatedAt" = $1 where "tenantId" = $2 and id = $3`, [now, tenantId, audit.loserId], tx);

    // Reverse every mechanically-repointed child row that is still where the merge put it.
    const repointed: Array<{ table: string; column: string; ids: string[] }> = audit.repointedRows?.repointed ?? [];
    const notRecoverable: Array<{ table: string; column: string; ids: string[] }> = audit.repointedRows?.deleted ?? [];
    const holders = survivor ? await mergedOnwards(tx, table, tenantId, audit.survivorId) : [audit.survivorId];
    for (const entry of repointed) {
      let ids = entry.ids;
      if (entry.table === "CustomFieldValue") {
        // A custom field somebody changed since stays with the record they changed it on. (Merges before 1 Jan 2027
        // stamped the moved values a moment after their own time, hence the ten seconds.)
        const changed = await query<{ id: string; key: string | null; label: string | null }>(
          `select v.id, f.key, f.label from "CustomFieldValue" v left join "FieldDefinition" f on f."tenantId" = v."tenantId" and f.id = v."fieldDefinitionId"
            where v."tenantId" = $1 and v.id = any($2::text[]) and v."recordId" = any($3::text[]) and v."updatedAt" > $4::timestamptz + interval '10 seconds' order by f.label`,
          [tenantId, ids, holders, audit.createdAt], tx);
        for (const value of changed) kept.push({ key: `customFields.${value.key ?? value.id}`, label: value.label ?? "Custom field" });
        ids = ids.filter((id) => !changed.some((value) => value.id === id));
      }
      if (ids.length === 0) continue;
      // ::text: a call's ids are uuids, which can't be compared with the saved text ids as they are.
      await execute(`update "${entry.table}" set "${entry.column}" = $1 where "tenantId" = $2 and id::text = any($3::text[]) and "${entry.column}"::text = any($4::text[])`, [audit.loserId, tenantId, ids, holders], tx);
    }
    // Places in call campaigns that gave way to the other record's, where the campaign and the record are still there.
    const removed = ((audit.repointedRows?.removed ?? []) as Array<Record<string, any>>).filter((place) => record(place.leadId ?? place.opportunityId));
    if (removed.length) {
      await execute(
        `insert into "CallCampaignMember" (${CAMPAIGN_MEMBER_COLUMNS}, "assignedTo")
         select ${CAMPAIGN_MEMBER_COLUMNS}, (select u.id from "User" u where u."tenantId" = $1 and u.id = place."assignedTo")
           from jsonb_populate_recordset(null::"CallCampaignMember", $2::jsonb) place
          where place."tenantId" = $1 and exists (select 1 from "CallCampaign" c where c."tenantId" = $1 and c.id = place."campaignId")
         on conflict do nothing`, [tenantId, JSON.stringify(removed)], tx);
    }

    await execute(`update "MergeAudit" set "unmergedAt" = $1, "unmergedBy" = $2 where "tenantId" = $3 and id = $4`, [now, user.id, tenantId, audit.id], tx);
    await createAuditLog(user, "UNMERGE", entityType, audit.survivorId, null, null, { loserId: audit.loserId, mergeAuditId, kept: kept.map((field) => field.key) }, tx);

    return { loserId: audit.loserId, survivorId: audit.survivorId, reversed: repointed, notRecoverable, kept };
  });
}

export async function listMergeAuditsForTenant(user: TenantUser, entityType: EntityType) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  // What the history shows. Never the saved records: they hold both people's numbers, also for someone who may not see them.
  return query(`select id, "entityType", "survivorId", "loserId", "mergedBy", "unmergedAt", "unmergedBy", "createdAt" from "MergeAudit" where "tenantId" = $1 and "entityType" = $2 order by "createdAt" desc limit 100`, [user.tenantId, entityType]);
}
