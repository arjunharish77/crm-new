import { randomUUID } from "crypto";
import { appBaseUrlString } from "@/lib/app-url";
import { surveyClosed } from "@/lib/case-survey";
import { execute, query, queryOne, queryAsSystem, queryOneAsSystem } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { assertModuleEnabled, isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { createUserNotification } from "@/lib/server/notifications";
import { requireTenantId } from "@/lib/server/tenant-guard";
import { withTransaction } from "@/lib/db/transaction";
import { PhoneValidationError } from "@/lib/phone";
import { systemActor } from "@/lib/server/system-actor";
import { buildCaseWhere, canOpenEveryCase, type CaseAccessUser } from "@/lib/server/case-access";

type TenantUser = {
  id: string;
  tenantId: string | null;
  isPlatformAdmin?: boolean;
};

// Low-score threshold below which a response triggers manager escalation (checklist item 15's
// "low-score escalation") -- 1-5 scale, matching the CHECK constraint on CaseSurveyResponse.score.
const LOW_SCORE_THRESHOLD = 2;

// Identified by its own row id, the same "the id itself is the unguessable token" convention
// the existing unsubscribe-link flow already uses (CommunicationOutbox.id as its own token) --
// no separate signed-token scheme exists anywhere else in this codebase's public routes to
// reuse instead.
//
// Nobody is signed in, so the survey's own row says which workspace this is; everything after that runs as that workspace.
async function surveyWorkspace(id: string): Promise<string | null> {
  return (await queryOneAsSystem<{ tenantId: string }>('select "tenantId" from "CaseSurveyResponse" where id = $1', [id]))?.tenantId ?? null;
}

export async function getCaseSurveyForPublic(id: string) {
  const tenantId = await surveyWorkspace(id);
  return tenantId ? runInWorkspace(tenantId, () => openSurvey(id)) : null;
}

async function openSurvey(id: string) {
  const row = await queryOne<any>(
    `select r.id, r."tenantId", r."caseId", r.channel, r."sentAt", r."respondedAt", r.score, r.comment, c."caseNumber", c.subject
     from "CaseSurveyResponse" r join "Case" c on c.id = r."caseId" and c."tenantId" = r."tenantId"
     where r.id = $1`,
    [id],
  );
  if (!row) return null;
  // A survey link for a tenant whose Service Desk is off is treated like an unknown link.
  if (!(await isModuleEnabledForTenant(row.tenantId, "SERVICE_DESK"))) return null;
  const { tenantId: _tenantId, caseId: _caseId, comment: _comment, ...survey } = row;
  return survey;
}

export async function submitCaseSurveyResponse(id: string, input: { score: number; comment?: string | null }) {
  const tenantId = await surveyWorkspace(id);
  if (!tenantId) throw new Error("CASE_SURVEY_NOT_FOUND");
  return runInWorkspace(tenantId, () => answerSurvey(id, input));
}

async function answerSurvey(id: string, input: { score: number; comment?: string | null }) {
  const existing = await queryOne<any>('select * from "CaseSurveyResponse" where id = $1', [id]);
  if (!existing) throw new Error("CASE_SURVEY_NOT_FOUND");
  if (!(await isModuleEnabledForTenant(existing.tenantId, "SERVICE_DESK"))) throw new Error("CASE_SURVEY_NOT_FOUND");
  if (existing.respondedAt) throw new Error("CASE_SURVEY_ALREADY_SUBMITTED");
  if (surveyClosed(existing)) throw new Error("CASE_SURVEY_ENDED");
  if (!Number.isFinite(input.score) || input.score < 1 || input.score > 5) throw new Error("CASE_SURVEY_SCORE_INVALID");

  const now = new Date().toISOString();
  const updated = await queryOne<any>(
    `update "CaseSurveyResponse" set "respondedAt" = $1, score = $2, comment = $3 where id = $4 and "tenantId" = $5 and "respondedAt" is null returning *`,
    [now, Math.round(input.score), input.comment?.trim() || null, id, existing.tenantId],
  );
  // Two at the same moment: the first one counts.
  if (!updated) throw new Error("CASE_SURVEY_ALREADY_SUBMITTED");

  if (updated) {
    const caseRow = await queryOne<{ tenantId: string }>('select "tenantId" from "Case" where id = $1', [updated.caseId]);
    if (caseRow) {
      const { runAutomationsForEvent } = await import("@/lib/repositories/automations-postgres");
      await runAutomationsForEvent({ id: "system", tenantId: caseRow.tenantId }, "CASE_SATISFACTION_SUBMITTED", "CASE", updated.caseId, updated).catch(() => undefined);
    }
  }

  if (updated && updated.score <= LOW_SCORE_THRESHOLD) {
    await escalateLowScoreSurvey(updated).catch(() => undefined);
  }
  return updated;
}

async function escalateLowScoreSurvey(response: any) {
  const caseRow = await queryOne<any>('select "tenantId", "caseNumber", subject, "ownerId" from "Case" where id = $1', [response.caseId]);
  if (!caseRow) return;
  if (!(await isModuleEnabledForTenant(caseRow.tenantId, "SERVICE_DESK"))) return;

  const targets = new Set<string>();
  if (caseRow.ownerId) {
    targets.add(caseRow.ownerId);
    const owner = await queryOne<{ managerId: string | null }>('select "managerId" from "User" where "tenantId" = $1 and id = $2', [caseRow.tenantId, caseRow.ownerId]);
    if (owner?.managerId) targets.add(owner.managerId);
  }
  for (const userId of targets) {
    await createUserNotification({
      tenantId: caseRow.tenantId,
      userId,
      title: "Low satisfaction score received",
      message: `Case #${caseRow.caseNumber} "${caseRow.subject}" received a satisfaction score of ${response.score}/5.`,
      data: { entityType: "CASE", entityId: response.caseId, caseId: response.caseId },
      category: "CASES",
    }).catch(() => undefined);
  }
}

// Worker job (checklist item 20): dispatches a survey for every recently-resolved case that
// hasn't already been sent one. Scoped to cases resolved in the last 3 days rather than an
// unbounded scan, matching this codebase's other worker jobs' bounded-lookback convention.
// WP07 (F04): BACKGROUND_JOB, disposition B -- worker-invoked recurring job, discovers
// recently-resolved cases across every tenant at once.
export async function dispatchCaseSurveys(limit = 100, now = new Date()) {
  const lookbackIso = new Date(now.getTime() - 3 * 24 * 60 * 60_000).toISOString();
  const candidates = await queryAsSystem<any>(
    `select c.id, c."tenantId", c."caseNumber", c.subject, c."requesterEmail", c."requesterPhone", c."resolvedAt"
     from "Case" c join "Tenant" t on t.id = c."tenantId" and t.status = 'ACTIVE'
     where c."resolvedAt" is not null and c."resolvedAt" >= $1
       -- Nobody to ask, or no service desk any more: left out here, or they would fill every run (BE-16).
       and (coalesce(c."requesterEmail", '') <> '' or coalesce(c."requesterPhone", '') <> '')
       and not exists (select 1 from "TenantModuleEntitlement" e where e."tenantId" = c."tenantId" and e."moduleKey" = 'SERVICE_DESK' and e.status in ('DISABLED', 'SUSPENDED'))
       and not exists (select 1 from "CaseSurveyResponse" r where r."caseId" = c.id)
     -- A different order each run, so cases that can't be sent don't keep the others waiting.
     order by md5(c.id || $3) limit $2`,
    [lookbackIso, limit, now.toISOString()],
  );

  let sent = 0;
  for (const caseRow of candidates) {
    if (!(await isModuleEnabledForTenant(caseRow.tenantId, "SERVICE_DESK"))) continue;
    const channel = caseRow.requesterEmail ? "EMAIL" : caseRow.requesterPhone ? "SMS" : null;
    const recipient = caseRow.requesterEmail || caseRow.requesterPhone;
    if (!channel || !recipient) continue;

    const responseId = randomUUID();
    const nowIso = new Date().toISOString();
    const { queueCommunicationForTenant } = await import("@/lib/server/communications");
    // APP_URL like every other emailed link (APP_PUBLIC_URL was never set, so the link was relative).
    const surveyUrl = `${appBaseUrlString()}/case-survey/${responseId}`;
    const actor = systemActor(caseRow.tenantId);
    // B17: the "survey sent" marker and its message commit together in the case's tenant, under
    // the case lock, so a failed queue leaves the case eligible for the next run and two
    // overlapping runs cannot both survey it.
    const queued = await withTransaction(actor, async (tx) => {
      const locked = await queryOne<{ id: string }>('select id from "Case" where "tenantId" = $1 and id = $2 for update', [caseRow.tenantId, caseRow.id], tx);
      if (!locked) return false;
      if (await queryOne('select id from "CaseSurveyResponse" where "tenantId" = $1 and "caseId" = $2 limit 1', [caseRow.tenantId, caseRow.id], tx)) return false;
      await execute(
        `insert into "CaseSurveyResponse" (id, "tenantId", "caseId", channel, "sentAt", "createdAt") values ($1,$2,$3,$4,$5,$5)`,
        [responseId, caseRow.tenantId, caseRow.id, channel, nowIso],
        tx,
      );
      await queueCommunicationForTenant(actor, {
        channel,
        recipient,
        subject: `How did we do? Case #${caseRow.caseNumber}`,
        body: `We recently resolved your case "${caseRow.subject}". Please rate your experience: ${surveyUrl}`,
        sourceType: "CASE_SURVEY",
        sourceId: responseId,
        entityType: "CASE",
        entityId: caseRow.id,
        mergedFields: [],
      }, tx);
      return true;
    }).catch(async (error) => {
      // A recipient that can never be messaged (an invalid phone number) is marked as surveyed
      // without a message, so it is not retried every run; other failures retry next run.
      if (error instanceof PhoneValidationError) {
        await withTransaction(actor, (tx) => execute(
          `insert into "CaseSurveyResponse" (id, "tenantId", "caseId", channel, "sentAt", "createdAt")
           select $1,$2,$3,$4,$5,$5 where not exists (select 1 from "CaseSurveyResponse" where "tenantId" = $2 and "caseId" = $3)`,
          [responseId, caseRow.tenantId, caseRow.id, channel, nowIso],
          tx,
        )).catch(() => undefined);
      }
      return false;
    });
    if (queued) sent += 1;
  }
  return { sent };
}

export async function listCaseSurveyResponsesForTenant(user: TenantUser, caseId?: string) {
  const tenantId = requireTenantId(user);
  await assertModuleEnabled(tenantId, "SERVICE_DESK", { isPlatformAdmin: user.isPlatformAdmin });
  const clauses = ['"tenantId" = $1'];
  const values: unknown[] = [tenantId];
  if (caseId) {
    values.push(caseId);
    clauses.push(`"caseId" = $${values.length}`);
  }
  // Only the responses of cases this person can open.
  if (!canOpenEveryCase(user as CaseAccessUser)) {
    const scope = buildCaseWhere(user as CaseAccessUser);
    const offset = values.length;
    values.push(...scope.values);
    clauses.push(`"caseId" in (select id from "Case" ${scope.sql.replace(/\$(\d+)/g, (_, index) => `$${Number(index) + offset}`)})`);
  }
  return query<any>(`select * from "CaseSurveyResponse" where ${clauses.join(" and ")} order by "sentAt" desc`, values);
}
