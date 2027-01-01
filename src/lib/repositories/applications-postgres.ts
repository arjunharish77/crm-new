import { withUserManagementContext } from "@/lib/server/user-management-context";
import { errorDetail, logEvent } from '@/lib/server/logger';
import { createHash, randomUUID } from 'crypto';
import { z } from 'zod';
import { query, queryOne, execute, type Queryable } from '@/lib/db/query';
import { withTransaction } from '@/lib/db/transaction';
import { assertModuleEnabled } from '@/lib/server/module-entitlements';
import { assertStorageAvailable } from '@/lib/server/usage-limits';
import { addOpenLeadClause, applyRecordScopeClause, orReportsClause, recordAccessLevel } from '@/lib/server/record-scope';
import { reportsTo } from '@/lib/server/reporting-line';
import { applyLinkedRecordClause } from '@/lib/server/case-access';
import { canUseApplications, type ApplicationActor } from '@/lib/application-access';
import { pickApplicationOwner, type ApplicationImplied } from '@/lib/application-defaults';
import { applicationRuleSchema, defaultApplicationRule, formatApplicationNumber, type ApplicationNumberRule } from '@/lib/application-numbering';
import { escapeLike } from '@/lib/query-filters';
import { customFilterColumns, filterTimeZone, searchableName } from '@/lib/server/list-filters';
import { closeLinkedColumns, contactLeadSql } from '@/lib/server/open-links';
import { isFieldHidden, maskLinkedColumns, maskLinkedLead } from '@/lib/server/record-privacy';
import { auditMetadataFor, userIdForWrite, type ChangeSource } from '@/lib/change-source';
import { redactForLog } from '@/lib/log-redaction';
import { NO_OWNER } from '@/lib/application-list';
import { assertFilterGroupsSupported, buildGroupedFilterClause } from '@/lib/query-filters';
import { FieldRuleError } from '@/lib/field-rules';
import { PhoneValidationError } from '@/lib/phone';
import { customFieldFilterColumns, loadCustomFieldValues } from '@/lib/repositories/custom-field-values-postgres';
import { applicationFieldsFor, auditApplicationChange, missingStageFields, withApplicationValues, writeApplicationValues, type ApplicationValueChange, type ApplicationValues } from '@/lib/server/application-fields';

export class ApplicationError extends Error {
    constructor(public status: number, message: string) { super(message); }
}
const id = z.string().trim().min(1).max(100);
const valuesSchema = z.record(z.string().max(200), z.unknown()).refine(values => Object.keys(values).length <= 500 && JSON.stringify(values).length <= 500_000, 'Too much was sent at once.');
export const createApplicationSchema = z.object({ leadId: id, programId: id, stageId: id, courseId: id.nullable().default(null), intakeId: id.nullable().default(null), opportunityId: id.nullable().default(null), requestKey: z.string().uuid(), customFields: valuesSchema.optional() });
const applicationOwnerSchema = z.object({ ownerId: id, expectedOwnerId: id.nullable().optional(), reason: z.string().trim().max(2000).optional() });
export async function assertApplicationAccess(user: ApplicationActor, action: 'read' | 'create' | 'update' | 'manage') {
    if (!canUseApplications(user, action)) throw new ApplicationError(403, 'You do not have permission to access this application action.');
    await assertModuleEnabled(user.tenantId, 'PRODUCT_CATALOG');
}
export function appScope(user: ApplicationActor, values: unknown[], clauses: string[]) {
    if (user.isTenantAdmin || user.isPlatformAdmin || recordAccessLevel(user) === 'ALL') return;
    values.push(user.id);
    const actor = values.length;
    const reports = orReportsClause(user, 'a."ownerId"', actor, 1);
    if (recordAccessLevel(user) === 'TEAM' && user.teamId) {
        values.push(user.teamId);
        clauses.push(`(a."ownerId" = $${actor} or a."ownerId" in (select id from "User" where "tenantId"=$1 and "teamId"::text=$${values.length})${reports})`);
    } else clauses.push(`(a."ownerId"=$${actor}${reports})`);
}
const selectApplication = `select a.id, a."applicationNumber", a."leadId", a."opportunityId", a."programId", a."courseId", a."intakeId", a."stageId", a."ownerId", a."createdAt", l.name as "applicantName", p.name as "programName", u.name as "universityName", s.name as "stageName", c.name as "courseName", i.name as "intakeName", o.name as "ownerName", opp.title as "opportunityTitle", opp."opportunityTypeId",
 case when s."isWon" then 'WON' when s."isClosed" then 'CLOSED' else 'OPEN' end as "stageState"
 from "Application" a join "Program" p on p.id=a."programId" and p."tenantId"=a."tenantId"
 join "University" u on u.id=p."universityId" and u."tenantId"=a."tenantId"
 join "ApplicationStage" s on s.id=a."stageId" and s."tenantId"=a."tenantId"
 left join "Lead" l on l.id=a."leadId" and l."tenantId"=a."tenantId"
 left join "Course" c on c.id=a."courseId" and c."tenantId"=a."tenantId"
 left join "Intake" i on i.id=a."intakeId" and i."tenantId"=a."tenantId"
 left join "User" o on o.id=a."ownerId" and o."tenantId"=a."tenantId"
 left join "Opportunity" opp on opp.id=a."opportunityId" and opp."tenantId"=a."tenantId"`;
export async function getApplication(user: ApplicationActor, applicationId: string, tx?: Queryable) {
    await assertApplicationAccess(user, 'read');
    const record = await findApplication(user, applicationId, tx);
    return record && (await withApplicationValues(user, await visibleApplications(user, [record]), tx))[0];
}
/**
 * The applicant's name and the opportunity's title follow the field rules of those records (23 Dec 2026). A lead or
 * opportunity this person can't open isn't named: the row says `leadClosed` / `opportunityClosed` (27 Dec 2026).
 * The applicant still is where they have an opportunity of that lead.
 */
async function visibleApplications<T extends Record<string, any>>(user: ApplicationActor, rows: T[]): Promise<T[]> {
    const open = await closeLinkedColumns(user as any, rows, { lead: ['applicantName'], opportunity: ['opportunityTitle'] });
    return maskLinkedColumns(user as any, open, { lead: { applicantName: 'name' }, opportunity: { opportunityTitle: 'title' }, opportunityType: 'opportunityTypeId' });
}
// Authorization is checked before opening create transactions; avoid acquiring another
// pool connection while a transaction holds locks under concurrent submissions.
async function findApplication(user: ApplicationActor, applicationId: string, tx?: Queryable, lock = false) {
    const values: unknown[] = [user.tenantId, applicationId]; const clauses = ['a."tenantId"=$1', 'a.id=$2']; appScope(user, values, clauses);
    // Lock the base row first, then read its joins in a fresh statement snapshot.
    // Locking a joined stage snapshot can miss a row after another writer changes stageId.
    if (lock && !await queryOne(`select a.id from "Application" a where ${clauses.join(' and ')} for update`, values, tx)) return null;
    return queryOne<any>(`${selectApplication} where ${clauses.join(' and ')}`, values, tx);
}
// A program's checklist `c` with the document `d` that counts for an application, and who reviewed it. The latest
// document is authoritative: an older verified file cannot hide a rejected replacement.
const checklistDocument = (applicationId: string) => `left join lateral (select * from "ApplicationDocument" d where d."tenantId"=c."tenantId" and d."applicationId"=${applicationId} and d."checklistItemId"=c.id order by d."createdAt" desc,d.id desc limit 1) d on true
      left join "User" u on u.id=d."reviewerId" and u."tenantId"=c."tenantId"`;
const documentStatus = `case when d.id is null or d."uploadStatus"<>'UPLOADED' then 'MISSING'
           when d."expiryDate" < current_date then 'EXPIRED'
           when d."verificationStatus"='VERIFIED' and nullif(btrim(d."fileStoragePath"),'') is not null and d."verifiedAt" is not null and u.id is not null then 'VERIFIED'
           when d."verificationStatus"='REJECTED' then 'REJECTED' else 'PENDING' end`;
const requiredDocument = (condition: string) => `exists (select 1 from "ApplicationChecklist" c ${checklistDocument('a.id')} where c."tenantId"=a."tenantId" and c."programId"=a."programId" and c."isActive" and c."isRequired" and (${documentStatus}) ${condition})`;
// NEEDED: a required document is missing, rejected or expired. TO_REVIEW: one is uploaded and waits for a review. COMPLETE: all are verified, or none is required.
const documentFilters = { NEEDED: requiredDocument(`in ('MISSING','REJECTED','EXPIRED')`), TO_REVIEW: requiredDocument(`= 'PENDING'`), COMPLETE: `not ${requiredDocument(`<> 'VERIFIED'`)}` } as const;
export type ApplicationListOptions = {
    leadId?: string | null; opportunityId?: string | null; limit?: number;
    /** `stageName`: every programme has its own stages, so a list over all of them is filtered by the name. `ownerId` "none": nobody. */
    stageId?: string | null; stageName?: string | null; programId?: string | null; ownerId?: string | null; state?: 'OPEN' | 'CLOSED' | null; documents?: keyof typeof documentFilters | null;
    /** Conditions on the workspace's own fields: `customFields.<key>`. */
    fields?: unknown;
    /** Refuse a condition without a value too, instead of leaving it out. One that can't be applied is always refused. */
    strictFields?: boolean;
};
/** An applicant is found and named only where this person can open the lead. `leadId` / `opportunityId`: that record's applications, with those of records merged into it. */
export async function listApplications(user: ApplicationActor, search: string, page: number, options: ApplicationListOptions = {}) {
    await assertApplicationAccess(user, 'read');
    const { where, values } = await listWhere(user, search, options);
    const limit = Math.min(200, Math.max(1, Math.floor(options.limit || 25)));
    const count = await queryOne<{ total: string }>(`select count(*)::text as total from (${selectApplication} where ${where}) x`, values);
    values.push(limit, (Math.max(1, page) - 1) * limit);
    const data = await query<any>(`${selectApplication} where ${where} order by a."createdAt" desc,a.id desc limit $${values.length - 1} offset $${values.length}`, values);
    return { data: await withApplicationValues(user, await visibleApplications(user, data)), total: Number(count?.total ?? 0), page, limit };
}
const MOST_IDS = 2000;
/** The ids of everything the list's filters match, for "Select all". */
export async function applicationIds(user: ApplicationActor, search: string, options: ApplicationListOptions = {}): Promise<{ ids: string[]; truncated: boolean; cap: number }> {
    await assertApplicationAccess(user, 'read');
    const { where, values } = await listWhere(user, search, options);
    const rows = await query<{ id: string }>(`${selectApplication} where ${where} order by a."createdAt" desc,a.id desc limit ${MOST_IDS + 1}`, values);
    return { ids: rows.slice(0, MOST_IDS).map(row => row.id), truncated: rows.length > MOST_IDS, cap: MOST_IDS };
}
async function listWhere(user: ApplicationActor, search: string, options: ApplicationListOptions) {
    const values: unknown[] = [user.tenantId, `%${escapeLike(search.slice(0, 150))}%`];
    const nameHidden = isFieldHidden(user as any, 'leads', 'name');
    const mayHaveName = nameHidden ? null : contactLeadSql(user as any, values, 'l');
    const byName = nameHidden ? '' : ` or (${searchableName(user as any, 'l.name')} ilike $2${mayHaveName ? ` and ${mayHaveName}` : ''})`;
    const clauses = ['a."tenantId"=$1', `(a."applicationNumber" ilike $2${byName} or p.name ilike $2)`]; appScope(user, values, clauses);
    if (options.leadId) applyLinkedRecordClause(clauses, values, user, 1, 'LEAD', options.leadId, 'a."leadId"');
    if (options.opportunityId) applyLinkedRecordClause(clauses, values, user, 1, 'OPPORTUNITY', options.opportunityId, 'a."opportunityId"');
    for (const [column, value] of [['stageId', options.stageId], ['programId', options.programId], ['ownerId', options.ownerId === NO_OWNER ? null : options.ownerId]] as const) {
        if (value) { values.push(value); clauses.push(`a."${column}"=$${values.length}`); }
    }
    if (options.ownerId === NO_OWNER) clauses.push('a."ownerId" is null');
    if (options.stageName) { values.push(options.stageName); clauses.push(`s.name=$${values.length}`); }
    if (options.state) clauses.push(`${options.state === 'OPEN' ? 'not ' : ''}(s."isClosed" or s."isWon")`);
    if (options.documents) clauses.push(documentFilters[options.documents]);
    if (options.fields) {
        const columns = customFilterColumns(user as any, 'applications', await customFieldFilterColumns(user.tenantId, 'APPLICATION', 'a', options.fields));
        assertFilterGroupsSupported(options.fields, columns, !!options.strictFields);
        buildGroupedFilterClause(clauses, values, options.fields as any, columns, await filterTimeZone(user.tenantId, options.fields, columns), user.tenantId);
    }
    return { where: clauses.join(' and '), values };
}
/** An application as automations see it: names beside the ids, the kind of stage, and how many required documents aren't verified. */
export async function applicationForAutomation(tenantId: string, applicationId: string, tx?: Queryable): Promise<Record<string, unknown> | null> {
    const row = await queryOne<any>(`${selectApplication} where a."tenantId"=$1 and a.id=$2`, [tenantId, applicationId], tx);
    if (!row) return null;
    const more = await queryOne<{ documentsLeft: number }>(`select (select count(*)::int from "ApplicationChecklist" c ${checklistDocument('a.id')} where c."tenantId"=a."tenantId" and c."programId"=a."programId" and c."isActive" and c."isRequired" and (${documentStatus}) <> 'VERIFIED') as "documentsLeft"
        from "Application" a where a."tenantId"=$1 and a.id=$2`, [tenantId, applicationId], tx);
    const customFields = (await loadCustomFieldValues(tenantId, 'APPLICATION', [applicationId], tx)).get(applicationId) ?? {};
    return { ...row, ...more, customFields };
}
export type ApplicationEvent = 'APPLICATION_CREATED' | 'APPLICATION_UPDATED' | 'APPLICATION_STAGE_CHANGED' | 'APPLICATION_DOCUMENT_UPLOADED' | 'APPLICATION_DOCUMENT_REVIEWED';
// Starts the automations that wait for this. Called once the change is saved; nothing here can undo or fail it.
/** What changed, as the trigger "Application changed" names it: stageId, ownerId, eligibility, customFields.<key>. */
const startChanged = (user: ApplicationActor, applicationId: string, changedFields: string[], about: Record<string, unknown> = {}) => changedFields.length ? startAutomations(user, 'APPLICATION_UPDATED', applicationId, { ...about, changedFields }) : Promise.resolve();
const valueNames = (change: ApplicationValueChange) => change.changed.map(key => `customFields.${key}`);
/** Saving values can be refused by the workspace's own rules for a field; that is an answer for the person, not an error. */
async function refusingBadValues<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) {
        if (error instanceof FieldRuleError || error instanceof PhoneValidationError) throw new ApplicationError(400, error.message);
        if (error instanceof Error && error.message === 'CUSTOM_FIELD_VALUE_INVALID') throw new ApplicationError(400, 'One of the values doesn’t fit its field. Check the numbers and dates.');
        throw error;
    }
}
async function startAutomations(user: ApplicationActor, event: ApplicationEvent, applicationId: string, about: Record<string, unknown> = {}) {
    if (!user.tenantId) return;
    try {
        if (!await queryOne(`select 1 as found from "AutomationV2" where "tenantId"=$1 and "isActive" and "deletedAt" is null and "publishedVersion">0 and trigger->>'type'=$2 limit 1`, [user.tenantId, event])) return;
        const record = await applicationForAutomation(user.tenantId, applicationId);
        if (!record) return;
        const { runAutomationsForEvent } = await import('@/lib/repositories/automations-postgres');
        await runAutomationsForEvent(user, event, 'APPLICATION', applicationId, { ...record, ...about });
    } catch (error) {
        console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'error', msg: 'APPLICATION_AUTOMATIONS_FAILED', event, error: redactForLog(error instanceof Error ? error.message : String(error)) }));
    }
}
/**
 * Gives an application to somebody else. For people who manage applications; the new owner must be able to open
 * applications, or nobody would work on it. The lead and the opportunity keep their own owners.
 */
export async function changeApplicationOwner(user: ApplicationActor, applicationId: string, raw: unknown) {
    await assertApplicationAccess(user, 'read'); await assertApplicationAccess(user, 'manage');
    const input = applicationOwnerSchema.parse(raw);
    await assertCanOwnApplications(user, input.ownerId);
    const given = await giveApplication(user, applicationId, input);
    if (given.changed) await startChanged(user, applicationId, ['ownerId']);
    if (given.changed) await tellNewOwner(user, input.ownerId, 'An application is yours now', given.about, { entityType: 'APPLICATION', entityId: applicationId, applicationId });
    return { ownerId: input.ownerId };
}
async function assertCanOwnApplications(user: ApplicationActor, ownerId: string) {
    const { getActingUserById } = await import('@/lib/server/acting-user');
    const target = await getActingUserById(ownerId);
    if (!target || target.tenantId !== user.tenantId) throw new ApplicationError(400, 'Choose an active person of this workspace.');
    if (!canUseApplications(target, 'read')) throw new ApplicationError(400, 'This person has no access to applications. Change their role first, or choose somebody else.');
}
async function giveApplication(user: ApplicationActor, applicationId: string, input: z.infer<typeof applicationOwnerSchema>): Promise<{ changed: boolean; about: string }> {
    return withTransaction({ id: user.id, tenantId: user.tenantId }, async tx => {
        const application = await findApplication(user, applicationId, tx, true);
        if (!application) throw new ApplicationError(404, 'Application not found.');
        const about = `${application.applicationNumber}, ${application.programName}`;
        if (application.ownerId === input.ownerId) return { changed: false, about };
        if (input.expectedOwnerId !== undefined && (application.ownerId ?? null) !== input.expectedOwnerId) throw new ApplicationError(409, 'The owner changed since you opened this application. Refresh before trying again.');
        await execute(`update "Application" set "ownerId"=$3,"updatedAt"=now() where id=$1 and "tenantId"=$2`, [applicationId, user.tenantId, input.ownerId], tx);
        await execute(`insert into "AuditLog" (id,"tenantId","userId",action,"entityType","entityId",before,after,metadata,"createdAt") values ($1,$2,$3,'UPDATE','APPLICATION',$4,$5,$6,$7,now())`, [randomUUID(), user.tenantId, user.id, applicationId, JSON.stringify({ ownerId: application.ownerId }), JSON.stringify({ ownerId: input.ownerId }), JSON.stringify({ ...(input.reason ? { reason: input.reason } : {}), ...madeWith(user) })], tx);
        if ((await queryOne<{ status: string }>(`select status from "User" where id=$1 and "tenantId"=$2`, [input.ownerId, user.tenantId], tx))?.status !== 'ACTIVE') throw new ApplicationError(400, 'Choose an active person of this workspace.');
        return { changed: true, about };
    });
}
async function tellNewOwner(user: ApplicationActor, ownerId: string, title: string, message: string, about: Record<string, unknown>) {
    if (ownerId === user.id) return;
    await execute(`insert into "Notification" (id,"tenantId","userId",title,message,data,category,"isRead","createdAt")
        select $1,$2,u.id,$4,$5,$6,'APPLICATIONS',false,now() from "User" u where u.id=$3 and u."tenantId"=$2 and not coalesce(u.preferences#>'{notifications,mutedCategories}' @> '["APPLICATIONS"]'::jsonb,false)`,
        [randomUUID(), user.tenantId, ownerId, title, message, JSON.stringify({ ...about, type: 'APPLICATION_OWNER' })]);
}
const bulkSchema = z.object({ ids: z.array(id).min(1).max(100), ownerId: id.optional(), stageName: z.string().trim().min(1).max(200).optional(), reason: z.string().trim().max(2000).optional(), customFields: valuesSchema.optional() })
    .refine(value => Boolean(value.ownerId) !== Boolean(value.stageName), 'Choose a new owner or a new stage.')
    .refine(value => !value.stageName || (value.reason ?? '').length >= 3, 'Explain why this stage is changing (at least 3 characters).');
export type BulkApplicationResult = { changed: number; same: number; refused: Array<{ id: string; number: string | null; reason: string }> };
/**
 * A new owner, or another stage, for several applications. Each one is changed by itself with all the rules that hold
 * when it is changed alone; one that is refused doesn't stop the others. The stage is given by name: each program has
 * its own stages. The new owner is told once.
 */
export async function changeApplications(user: ApplicationActor, raw: unknown): Promise<BulkApplicationResult> {
    const input = bulkSchema.parse(raw);
    await assertApplicationAccess(user, 'read'); await assertApplicationAccess(user, input.ownerId ? 'manage' : 'update');
    if (input.ownerId) await assertCanOwnApplications(user, input.ownerId);
    const result: BulkApplicationResult = { changed: 0, same: 0, refused: [] };
    for (const applicationId of new Set(input.ids)) {
        let number: string | null = null;
        try {
            const application = await findApplication(user, applicationId);
            if (!application) throw new ApplicationError(404, 'This application isn’t there any more, or isn’t open to you.');
            number = application.applicationNumber;
            if (input.ownerId) {
                const given = await giveApplication(user, applicationId, { ownerId: input.ownerId, reason: input.reason });
                result[given.changed ? 'changed' : 'same']++;
                if (given.changed) await startChanged(user, applicationId, ['ownerId']);
                continue;
            }
            const stage = await stageByName(user.tenantId!, application.programId, input.stageName!);
            if (!stage) throw new ApplicationError(400, `${application.programName} has no stage called “${input.stageName}”.`);
            if (stage === application.stageId) { result.same++; continue; }
            // What the stage asks for is filled in where it is empty; a value that is there stays.
            const asked = input.customFields && Object.keys(input.customFields).length ? await missingForStage(user.tenantId!, application, stage) : [];
            const customFields = Object.fromEntries(asked.filter(({ key }) => key in input.customFields!).map(({ key }) => [key, input.customFields![key]]));
            await transitionApplication(user, applicationId, { expectedStageId: application.stageId, stageId: stage, reason: input.reason ?? '', customFields });
            result.changed++;
        } catch (error) {
            // The ones before it are saved, so whatever happens to one is answered for that one.
            if (!(error instanceof ApplicationError)) { logEvent('error', 'application_bulk_change_failed', { applicationId, error: errorDetail(error) }); result.refused.push({ id: applicationId, number, reason: 'Something went wrong with this one. Try it again.' }); continue; }
            result.refused.push({ id: applicationId, number, reason: error.message });
        }
    }
    if (input.ownerId && result.changed) await tellNewOwner(user, input.ownerId, result.changed === 1 ? 'An application is yours now' : `${result.changed} applications are yours now`, 'Open Applications and choose “Mine” to see them.', { event: 'APPLICATIONS_GIVEN' });
    return result;
}
const missingForStage = async (tenantId: string, application: { id: string; programId: string }, stageId: string) =>
    missingStageFields(tenantId, application, (await queryOne<{ ids: unknown }>(`select "requiredFieldIds" as ids from "ApplicationStage" where "tenantId"=$1 and id=$2`, [tenantId, stageId]))?.ids);
const stageByName = async (tenantId: string, programId: string, name: string, tx?: Queryable) => (await queryOne<{ id: string }>(`select id from "ApplicationStage" where "tenantId"=$1 and "programId"=$2 and lower(trim(name))=lower(trim($3)) order by (name=$3) desc limit 1`, [tenantId, programId, name], tx))?.id;
/** The required documents that aren't verified, for applications this person was just shown by listApplications. */
export async function outstandingApplicationDocuments(user: ApplicationActor, applicationIds: string[]) {
    if (!applicationIds.length) return [];
    return query<{ applicationId: string; name: string; status: string }>(`select "applicationId",name,status from (select a.id as "applicationId",c.name,c."order",${documentStatus} as status from "Application" a join "ApplicationChecklist" c on c."tenantId"=a."tenantId" and c."programId"=a."programId" and c."isActive" and c."isRequired" ${checklistDocument('a.id')} where a."tenantId"=$1 and a.id=any($2::text[])) found where status<>'VERIFIED' order by "applicationId","order",name`, [user.tenantId, applicationIds]);
}
/** Changes the workspace's own fields of one application. Only the fields that are sent are written. */
export async function saveApplicationFields(user: ApplicationActor, applicationId: string, raw: unknown) {
    await assertApplicationAccess(user, 'read'); await assertApplicationAccess(user, 'update');
    const { customFields } = z.object({ customFields: valuesSchema }).parse(raw);
    const change = await refusingBadValues(() => withTransaction({ id: user.id, tenantId: user.tenantId }, async tx => {
        const application = await findApplication(user, applicationId, tx, true);
        if (!application) throw new ApplicationError(404, 'Application not found.');
        return storeValues(user, application, customFields, tx);
    }));
    await startChanged(user, applicationId, valueNames(change));
    return getApplication(user, applicationId);
}
/** The values, their place in the history and the time of the change, under the lock the caller holds. */
async function storeValues(user: ApplicationActor, application: { id: string; programId: string }, values: ApplicationValues, tx: Queryable, options: Parameters<typeof writeApplicationValues>[4] = {}) {
    const change = await writeApplicationValues(user, application, values, tx, options);
    if (change.changed.length) {
        await execute(`update "Application" set "updatedAt"=now() where id=$1 and "tenantId"=$2`, [application.id, user.tenantId], tx);
        await auditApplicationChange(user, application.id, { customFields: change.before }, { customFields: change.after }, tx);
    }
    return change;
}
/** A portal's answers, once the person sent them in: own fields, and what eligibility is checked by. An answer a field can't hold is left out. */
export async function saveApplicationAnswers(user: ApplicationActor, applicationId: string, values: { custom: ApplicationValues; facts: Record<string, unknown> }) {
    const { eligibilityFactsSchema } = await import('@/lib/application-eligibility');
    const changed = await withTransaction({ id: user.id, tenantId: user.tenantId }, async tx => {
        const now = await queryOne<{ id: string; programId: string; eligibilityFacts: unknown }>(`select id,"programId","eligibilityFacts" from "Application" where id=$1 and "tenantId"=$2 for update`, [applicationId, user.tenantId], tx);
        if (!now) return [];
        const names = valueNames(await storeValues(user, now, values.custom, tx, { free: true, skipInvalid: true }));
        const before = eligibilityFactsSchema.parse(now.eligibilityFacts), facts = eligibilityFactsSchema.parse({ ...before, ...values.facts });
        if (JSON.stringify(before) === JSON.stringify(facts)) return names;
        await execute(`update "Application" set "eligibilityFacts"=$3,"eligibilityVersion"="eligibilityVersion"+1,"updatedAt"=now() where id=$1 and "tenantId"=$2`, [applicationId, user.tenantId, JSON.stringify(facts)], tx);
        await auditApplicationChange(user, applicationId, { eligibilityFacts: before }, { eligibilityFacts: facts }, tx);
        return [...names, 'eligibility'];
    });
    await startChanged(user, applicationId, changed);
}
/** An automation's "Update application" step, in its run's transaction. It starts no other automation. */
export async function saveApplicationFieldsForAutomation(actor: { id: string; tenantId: string; changeSource?: ChangeSource | null }, applicationId: string, values: ApplicationValues, tx: Queryable): Promise<{ refused: string } | { changed: string[]; unknown: string[] }> {
    const { isModuleEnabledForTenant } = await import('@/lib/server/module-entitlements');
    if (!await isModuleEnabledForTenant(actor.tenantId, 'PRODUCT_CATALOG', tx)) return { refused: 'applications are switched off for this workspace' };
    const now = await queryOne<{ id: string; programId: string }>(`select id,"programId" from "Application" where id=$1 and "tenantId"=$2 for update`, [applicationId, actor.tenantId], tx);
    if (!now) return { refused: 'the application no longer exists' };
    const user = { ...actor, isTenantAdmin: true } as ApplicationActor;
    const known = new Set((await applicationFieldsFor(user, now.programId, tx)).map(field => field.key));
    const change = await storeValues(user, now, values, tx, { free: true });
    return { changed: change.changed, unknown: Object.keys(values).filter(key => !known.has(key)) };
}
export async function applicationOptions(user: ApplicationActor, search: string, programId: string | null, leadId: string | null, opportunityId: string | null = null) {
    await assertApplicationAccess(user, 'read');
    const values: unknown[] = [user.tenantId, `%${escapeLike(search.slice(0, 100))}%`, leadId];
    // Found and sorted as this person sees it: without a number or address hidden from them.
    const shownName = searchableName(user as any, 'l.name');
    const nameHidden = isFieldHidden(user as any, 'leads', 'name');
    // A hidden name can't be searched, so only the record the form was opened from is offered.
    const clauses = ['l."tenantId"=$1', nameHidden ? '($2::text is null or l.id=$3)' : `(${shownName} ilike $2 or l.id=$3)`]; applyRecordScopeClause(clauses, values, user, 'LEAD', 1, 'l');
    const leadRows = await query<any>(`select l.id,l.name from "Lead" l where ${clauses.join(' and ')} order by (l.id=$3) desc nulls last,${shownName},l.id limit 50`, values);
    const leads = leadRows.map((row) => maskLinkedLead(user as any, row));
    const programs = await query(`select p.id,p.name,u.id as "universityId",u.name as "universityName" from "Program" p join "University" u on u.id=p."universityId" and u."tenantId"=p."tenantId" where p."tenantId"=$1 and p."isActive" and u."isActive" order by u.name,p.name`, [user.tenantId]);
    const stages = programId ? await query(`select id,name,"requiredFieldIds" from "ApplicationStage" where "tenantId"=$1 and "programId"=$2 and not "isClosed" and not "isWon" and not "requiresVerifiedDocuments" and not "requiresEligibility" order by "order",name`, [user.tenantId, programId]) : [];
    const courses = programId ? await query(`select id,name from "Course" where "tenantId"=$1 and "programId"=$2 and "isActive" order by name`, [user.tenantId, programId]) : [];
    const intakes = programId ? await query(`select id,name from "Intake" where "tenantId"=$1 and "programId"=$2 and "isActive" order by "startDate" desc nulls last,name`, [user.tenantId, programId]) : [];
    const ov: unknown[] = [user.tenantId, leadId, programId];
    const oc = ['o."tenantId"=$1', 'o."leadId"=$2', 't."programId"=$3']; applyRecordScopeClause(oc, ov, user, 'OPPORTUNITY', 1, 'o');
    const opportunities = leadId && programId ? await query<any>(`select o.id,o.title as name,o."opportunityTypeId" from "Opportunity" o join "OpportunityType" t on t.id=o."opportunityTypeId" and t."tenantId"=o."tenantId" where ${oc.join(' and ')} order by o.title limit 100`, ov) : [];
    // What a start from a lead or opportunity implies (only records this user may see).
    let implied: ApplicationImplied = { leadId: null, opportunityId: null, programId: null };
    if (opportunityId) {
        const iv: unknown[] = [user.tenantId, opportunityId]; const ic = ['o."tenantId"=$1', 'o.id=$2']; applyRecordScopeClause(ic, iv, user, 'OPPORTUNITY', 1, 'o');
        const row = await queryOne<{ leadId: string; programId: string | null }>(`select o."leadId", t."programId" from "Opportunity" o join "OpportunityType" t on t.id=o."opportunityTypeId" and t."tenantId"=o."tenantId" where ${ic.join(' and ')}`, iv);
        if (row) implied = { leadId: row.leadId, opportunityId, programId: row.programId };
    } else if (leadId) {
        const iv: unknown[] = [user.tenantId, leadId]; const ic = ['o."tenantId"=$1', 'o."leadId"=$2', 't."programId" is not null', 'not coalesce(s."isClosed", false)']; applyRecordScopeClause(ic, iv, user, 'OPPORTUNITY', 1, 'o');
        const rows = await query<{ id: string; programId: string }>(`select o.id, t."programId" from "Opportunity" o join "OpportunityType" t on t.id=o."opportunityTypeId" and t."tenantId"=o."tenantId" left join "StageDefinition" s on s.id=o."stageId" where ${ic.join(' and ')} limit 2`, iv);
        if (rows.length === 1) implied = { leadId, opportunityId: rows[0].id, programId: rows[0].programId };
        else implied = { leadId, opportunityId: null, programId: null };
    }
    const fields = programId ? await applicationFieldsFor(user, programId) : [];
    return { leads, programs, stages, courses, intakes, fields, opportunities: maskLinkedColumns(user as any, opportunities, { opportunity: { name: 'title' }, opportunityType: 'opportunityTypeId' }), implied };
}
// What the change was made with, when it wasn't the person alone: their AI app, an AI agent, an API key.
const madeWith = (user: ApplicationActor) => auditMetadataFor(user as { changeSource?: ChangeSource | null });
async function audit(user: ApplicationActor, type: string, entityId: string, after: unknown, tx: Queryable) {
    await execute(`insert into "AuditLog" (id,"tenantId","userId",action,"entityType","entityId",after,metadata,"createdAt") values ($1,$2,$3,'CREATE',$4,$5,$6,$7,now())`, [randomUUID(),user.tenantId,user.id,type,entityId,JSON.stringify(after),madeWith(user)], tx);
}
/** The numbering rule an application gets: the most exact one that fits it, else the standard one. */
export async function applicationNumberRule(tenantId: string, about: { universityId: string; opportunityTypeId: string | null; intakeId: string | null }, tx?: Queryable): Promise<ApplicationNumberRule> {
    const configured = await queryOne<any>(`select * from "ApplicationNumberRule" where "tenantId"=$1 and ("universityId" is null or "universityId"=$2) and ("opportunityTypeId" is null or "opportunityTypeId"=$3) and ("intakeId" is null or "intakeId"=$4) order by (("universityId" is not null)::int+("opportunityTypeId" is not null)::int+("intakeId" is not null)::int) desc,("intakeId" is not null) desc,("opportunityTypeId" is not null) desc,id limit 1`,[tenantId,about.universityId,about.opportunityTypeId,about.intakeId],tx);
    return configured ? applicationRuleSchema.parse(configured) : defaultApplicationRule;
}
/** Every form a number of this workspace can have. */
export async function applicationNumberFormats(tenantId: string, tx?: Queryable): Promise<ApplicationNumberRule[]> {
    return [...(await query<any>('select * from "ApplicationNumberRule" where "tenantId"=$1', [tenantId], tx)).map(rule => applicationRuleSchema.parse(rule)), defaultApplicationRule];
}
export async function createApplication(user: ApplicationActor, raw: unknown) {
    await assertApplicationAccess(user, 'create'); await assertApplicationAccess(user, 'read');
    const input = createApplicationSchema.parse(raw);
    const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const saved = await refusingBadValues(() => withTransaction({ id: user.id, tenantId: user.tenantId }, async tx => {
        await query('select pg_advisory_xact_lock(hashtextextended($1,0))', [`application:${user.tenantId}:${user.id}:${input.requestKey}`], tx);
        const prior = await queryOne<{ id: string; requestHash: string }>(`select id,"requestHash" from "Application" where "tenantId"=$1 and "createdBy"=$2 and "requestKey"=$3`, [user.tenantId,user.id,input.requestKey],tx);
        if (prior) {
            if (prior.requestHash !== hash) throw new ApplicationError(409, 'This request was already used for different application details. Create a new application.');
            const record = await findApplication(user, prior.id, tx);
            if (!record) throw new ApplicationError(404, 'Application is no longer accessible.');
            return { record, replayed: true };
        }
        const lv: unknown[] = [user.tenantId,input.leadId]; const lc = ['l."tenantId"=$1','l.id=$2']; applyRecordScopeClause(lc,lv,user,'LEAD',1,'l');
        const leadRow = await queryOne<{ ownerId: string | null }>(`select l."ownerId" from "Lead" l where ${lc.join(' and ')}`,lv,tx);
        if (!leadRow) throw new ApplicationError(400,'Select an accessible applicant.');
        const program = await queryOne<{ universityId: string }>(`select p."universityId" from "Program" p join "University" u on u.id=p."universityId" and u."tenantId"=p."tenantId" where p.id=$1 and p."tenantId"=$2 and p."isActive" and u."isActive"`,[input.programId,user.tenantId],tx);
        if (!program) throw new ApplicationError(400,'Select an active program in this workspace.');
        if (!await queryOne(`select id from "ApplicationStage" where id=$1 and "tenantId"=$2 and "programId"=$3 and not "isClosed" and not "isWon" and not "requiresVerifiedDocuments" and not "requiresEligibility"`,[input.stageId,user.tenantId,input.programId],tx)) throw new ApplicationError(400,'Select an open initial stage without document or eligibility requirements for this program.');
        for (const [table, value] of [['Course',input.courseId],['Intake',input.intakeId]] as const) {
            if (value && !await queryOne(`select id from "${table}" where id=$1 and "tenantId"=$2 and "programId"=$3 and "isActive"`,[value,user.tenantId,input.programId],tx)) throw new ApplicationError(400,`Select an active ${table.toLowerCase()} for this program.`);
        }
        let opportunityTypeId: string | null = null; let opportunityOwnerId: string | null = null;
        if (input.opportunityId) {
            const ov: unknown[]=[user.tenantId,input.opportunityId,input.leadId,input.programId]; const oc=['o."tenantId"=$1','o.id=$2','o."leadId"=$3','t."programId"=$4']; applyRecordScopeClause(oc,ov,user,'OPPORTUNITY',1,'o');
            const opportunity = await queryOne<{ opportunityTypeId: string; ownerId: string | null }>(`select o."opportunityTypeId", o."ownerId" from "Opportunity" o join "OpportunityType" t on t.id=o."opportunityTypeId" and t."tenantId"=o."tenantId" where ${oc.join(' and ')}`,ov,tx);
            if (!opportunity) throw new ApplicationError(400,'Select an accessible opportunity linked to this applicant and program.');
            opportunityTypeId=opportunity.opportunityTypeId; opportunityOwnerId=opportunity.ownerId;
        }
        const rule = await applicationNumberRule(user.tenantId!, { universityId: program.universityId, opportunityTypeId, intakeId: input.intakeId }, tx);
        let applicationNumber = '';
        for (let attempt=0;attempt<100;attempt++) {
            const sequence=await queryOne<{ value: string }>(`insert into "ApplicationNumberCounter" ("tenantId",value) values ($1,1) on conflict ("tenantId") do update set value="ApplicationNumberCounter".value+1 returning value::text`,[user.tenantId],tx);
            applicationNumber=formatApplicationNumber(rule,sequence!.value,new Date());
            if (!await queryOne(`select id from "Application" where "tenantId"=$1 and "applicationNumber"=$2`,[user.tenantId,applicationNumber],tx)) break;
            applicationNumber='';
        }
        if (!applicationNumber) throw new ApplicationError(409,'Numbering rules conflict with existing numbers. Ask an administrator to review them.');
        // The record's owner owns the application (lead's owner, else the opportunity's), provided
        // the creator can still see it; otherwise the creator.
        const candidateIds = [leadRow.ownerId, opportunityOwnerId].filter((value): value is string => !!value);
        const people = candidateIds.length ? await query<{ id: string; teamId: string | null; eligible: boolean }>(
            `select u.id, u."teamId"::text as "teamId", (u.status = 'ACTIVE' and u."deletedAt" is null and coalesce(r.permissions->>'isPartnerRole','false') <> 'true') as eligible
             from "User" u left join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u.id = any($2::text[])`, [user.tenantId, candidateIds], tx) : [];
        const byId = new Map(await Promise.all(people.map(async (person) => [person.id, { ...person, reportsToActor: await reportsTo(user, person.id) }] as const)));
        const ownerId = pickApplicationOwner([leadRow.ownerId ? byId.get(leadRow.ownerId) ?? null : null, opportunityOwnerId ? byId.get(opportunityOwnerId) ?? null : null], { id: user.id, teamId: user.teamId ?? null, access: user.isTenantAdmin || user.isPlatformAdmin ? 'ALL' : recordAccessLevel(user) });
        const applicationId=randomUUID();
        await execute(`insert into "Application" (id,"tenantId","applicationNumber","leadId","opportunityId","programId","courseId","intakeId","stageId","ownerId","createdBy","requestKey","requestHash") values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,[applicationId,user.tenantId,applicationNumber,input.leadId,input.opportunityId,input.programId,input.courseId,input.intakeId,input.stageId,ownerId,user.id,input.requestKey,hash],tx);
        await execute(`insert into "ApplicationStageHistory" (id,"tenantId","applicationId","toStageId","changedById",notes) values ($1,$2,$3,$4,$5,'Application created')`,[randomUUID(),user.tenantId,applicationId,input.stageId,userIdForWrite(user)],tx);
        const values = await writeApplicationValues(user, { id: applicationId, programId: input.programId }, input.customFields, tx);
        await audit(user,'APPLICATION',applicationId,{applicationNumber,programId:input.programId,ownerId,...(values.changed.length ? { customFields: values.after } : {})},tx);
        return { record: await findApplication(user,applicationId,tx), replayed: false };
    }));
    if (!saved.replayed) await startAutomations(user, 'APPLICATION_CREATED', saved.record.id);
    return { ...saved, record: (await withApplicationValues(user, await visibleApplications(user, [saved.record])))[0] };
}
export async function numberingSettings(user: ApplicationActor) {
    await assertApplicationAccess(user,'manage');
    const rules=await query(`select r.*,u.name as "universityName",t.name as "opportunityTypeName",i.name as "intakeName" from "ApplicationNumberRule" r left join "University" u on u.id=r."universityId" and u."tenantId"=r."tenantId" left join "OpportunityType" t on t.id=r."opportunityTypeId" and t."tenantId"=r."tenantId" left join "Intake" i on i.id=r."intakeId" and i."tenantId"=r."tenantId" where r."tenantId"=$1 order by r."updatedAt" desc`,[user.tenantId]);
    const universities=await query(`select id,name from "University" where "tenantId"=$1 and "isActive" order by name`,[user.tenantId]);
    const types=await query(`select t.id,t.name,p."universityId",t."programId" from "OpportunityType" t join "Program" p on p.id=t."programId" and p."tenantId"=t."tenantId" where t."tenantId"=$1 order by t.name`,[user.tenantId]);
    const intakes=await query(`select i.id,i.name,i."programId",p."universityId" from "Intake" i join "Program" p on p.id=i."programId" and p."tenantId"=i."tenantId" where i."tenantId"=$1 and i."isActive" order by i.name`,[user.tenantId]);
    return {rules,universities,types,intakes,defaults:defaultApplicationRule};
}
export async function saveNumberingRule(user: ApplicationActor, raw: unknown) {
    await assertApplicationAccess(user,'manage'); const rule=applicationRuleSchema.parse(raw);
    return withTransaction({id:user.id,tenantId:user.tenantId},async tx=>{
        for (const [table,value] of [['University',rule.universityId],['OpportunityType',rule.opportunityTypeId],['Intake',rule.intakeId]] as const) {
            if(value&&!await queryOne(`select id from "${table}" where id=$1 and "tenantId"=$2`,[value,user.tenantId],tx)) throw new ApplicationError(400,'Numbering scope must belong to this workspace.');
        }
        if(rule.opportunityTypeId || rule.intakeId) {
            const scope=await queryOne<any>(`select (select "programId" from "OpportunityType" where id=$1 and "tenantId"=$3) as "typeProgram", (select "programId" from "Intake" where id=$2 and "tenantId"=$3) as "intakeProgram"`,[rule.opportunityTypeId,rule.intakeId,user.tenantId],tx);
            if(rule.opportunityTypeId&&!scope?.typeProgram) throw new ApplicationError(400,'Link the opportunity type to a catalog program first.');
            if(scope?.typeProgram&&scope?.intakeProgram&&scope.typeProgram!==scope.intakeProgram) throw new ApplicationError(400,'Opportunity type and intake must use the same program.');
            if(rule.universityId&&!await queryOne(`select id from "Program" where id=$1 and "tenantId"=$2 and "universityId"=$3`,[scope.typeProgram||scope.intakeProgram,user.tenantId,rule.universityId],tx)) throw new ApplicationError(400,'Numbering scope must use the same university.');
        }
        const result=await queryOne<any>(`insert into "ApplicationNumberRule" (id,"tenantId","universityId","opportunityTypeId","intakeId",prefix,suffix,padding,"financialYearStartMonth",timezone,"updatedBy") values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) on conflict ("tenantId",(coalesce("universityId",'')),(coalesce("opportunityTypeId",'')),(coalesce("intakeId",''))) do update set prefix=excluded.prefix,suffix=excluded.suffix,padding=excluded.padding,"financialYearStartMonth"=excluded."financialYearStartMonth",timezone=excluded.timezone,"updatedBy"=excluded."updatedBy","updatedAt"=now() returning *`,[randomUUID(),user.tenantId,rule.universityId,rule.opportunityTypeId,rule.intakeId,rule.prefix,rule.suffix,rule.padding,rule.financialYearStartMonth,rule.timezone,user.id],tx);
        await audit(user,'APPLICATION_NUMBER_RULE',result.id,rule,tx);return result;
    });
}

export const applicationTransitionSchema = z.object({
    expectedStageId: id,
    stageId: id,
    reason: z.string().trim().min(3, 'Explain why this stage is changing (at least 3 characters).').max(2000),
    /** The fields the stage asks for, filled in in the same window. */
    customFields: valuesSchema.optional(),
});

async function applicationChecklist(user: ApplicationActor, application: any, tx?: Queryable) {
    return query<any>(`select c.id,c.name,c.description,c."isRequired",d.id as "documentId",d.name as "filename",d."fileObjectId",d."reviewVersion",d.comments,d."verificationStatus",d."uploadStatus",d."rejectionReason",d."expiryDate",d."verifiedAt",u.name as "reviewerName",
      ${documentStatus} as status
      from "ApplicationChecklist" c
      ${checklistDocument('$2')}
      where c."tenantId"=$1 and c."programId"=$3 and c."isActive" order by c."order",c.name,c.id`, [user.tenantId, application.id, application.programId], tx);
}

export async function getApplicationWorkflow(user: ApplicationActor, applicationId: string) {
    const application = await getApplication(user, applicationId);
    if (!application) throw new ApplicationError(404, 'Application not found.');
    const checklist = await applicationChecklist(user, application);
    const found = await query<any>(`select id,name,"isClosed","isWon","requiresVerifiedDocuments","requiresEligibility","requiredFieldIds" from "ApplicationStage" where "tenantId"=$1 and "programId"=$2 order by "order",name,id`, [user.tenantId,application.programId]);
    const fields = await applicationFieldsFor(user, application.programId);
    // What each stage still asks for. A field hidden from this person is named, never shown.
    const stages = await Promise.all(found.map(async ({ requiredFieldIds, ...stage }) => ({ ...stage, asksFor: stage.id === application.stageId ? [] : await missingStageFields(user.tenantId!, application, requiredFieldIds) })));
    const reminder=await queryOne<any>(`select enabled,"nextRunAt","lastSentAt" from "ApplicationDocumentReminder" where "applicationId"=$1 and "tenantId"=$2 and "userId"=$3`,[application.id,user.tenantId,user.id]);
    return { checklist, stages, fields, reminder:reminder??{enabled:false}, canManageReminder:application.ownerId===user.id };
}

export async function transitionApplication(user: ApplicationActor, applicationId: string, raw: unknown) {
    await assertApplicationAccess(user, 'read');
    await assertApplicationAccess(user, 'update');
    const input = applicationTransitionSchema.parse(raw);
    const { application, from, values } = await refusingBadValues(() => withTransaction({ id:user.id, tenantId:user.tenantId }, tx => moveApplication(user, applicationId, input, tx)));
    const about = from ? { fromStageId: from.id, fromStageName: from.name } : {};
    if (from) await startAutomations(user, 'APPLICATION_STAGE_CHANGED', applicationId, about);
    await startChanged(user, applicationId, [...(from ? ['stageId'] : []), ...values], about);
    return application;
}
/**
 * An automation's "Change application stage" step, in its run's transaction. The stage's own rules hold (documents,
 * eligibility); a refusal comes back as words. The stage is given by name: each programme has its own stages. It starts no other automation, like the step for opportunities.
 */
export async function moveApplicationForAutomation(actor: { id: string; tenantId: string; changeSource?: ChangeSource | null }, applicationId: string, stageName: string, tx: Queryable): Promise<{ refused: string } | { stageId: string }> {
    const { isModuleEnabledForTenant } = await import('@/lib/server/module-entitlements');
    if (!await isModuleEnabledForTenant(actor.tenantId, 'PRODUCT_CATALOG', tx)) return { refused: 'applications are switched off for this workspace' };
    // Only admins publish automations, so the step acts with an admin's rights.
    const user = { ...actor, isTenantAdmin: true } as ApplicationActor;
    const now = await queryOne<{ stageId: string; programId: string }>(`select "stageId","programId" from "Application" where id=$1 and "tenantId"=$2 for update`, [applicationId, actor.tenantId], tx);
    if (!now) return { refused: 'the application no longer exists' };
    const stageId = await stageByName(actor.tenantId, now.programId, stageName, tx);
    if (!stageId) return { refused: `its program has no stage called “${stageName}”` };
    if (now.stageId === stageId) return { refused: 'the application is already in this stage' };
    try {
        await moveApplication(user, applicationId, { expectedStageId: now.stageId, stageId, reason: 'Moved by an automation' }, tx);
        return { stageId };
    } catch (error) {
        if (!(error instanceof ApplicationError)) throw error;
        return { refused: error.message.replace(/\.$/, '').replace(/^./, letter => letter.toLowerCase()) };
    }
}
async function moveApplication(user: ApplicationActor, applicationId: string, input: z.infer<typeof applicationTransitionSchema>, tx: Queryable): Promise<{ application: any; from: { id: string; name: string } | null; values: string[] }> {
        const application = await findApplication(user, applicationId, tx, true);
        if (!application) throw new ApplicationError(404, 'Application not found.');
        // A retry after a committed response must not add another history/audit event.
        if (application.stageId === input.stageId) return { application, from: null, values: [] };
        if (application.stageId !== input.expectedStageId) throw new ApplicationError(409, 'The stage changed since you opened this application. Refresh before trying again.');
        const stages = await query<any>(`select id,"isClosed","isWon","requiresVerifiedDocuments","requiresEligibility","requiredFieldIds" from "ApplicationStage" where "tenantId"=$1 and "programId"=$2 and id in ($3,$4) for share`, [user.tenantId,application.programId,application.stageId,input.stageId],tx);
        const target = stages.find(stage=>stage.id===input.stageId);
        const source = stages.find(stage=>stage.id===application.stageId);
        if (!target || !source) throw new ApplicationError(400, 'Select a stage belonging to this application’s program.');
        if ((source.isClosed || source.isWon || target.isClosed || target.isWon) && !canUseApplications(user,'manage')) throw new ApplicationError(403, 'Applications manage permission is required to close, mark won or reopen an application.');
        const written = await storeValues(user, application, input.customFields ?? {}, tx);
        const empty = await missingStageFields(user.tenantId!, application, target.requiredFieldIds, tx);
        if (empty.length) throw new ApplicationError(409, `Fill in ${empty.map(field => field.label).join(', ')} before entering this stage.`);
        if (target.requiresEligibility) {
            const eligibility=await evaluateSavedApplicationEligibility(user,application,tx);
            if(eligibility.evaluation.status!=='MET')throw new ApplicationError(409,'Eligibility requirements are not fully met. Open Eligibility to resolve missing information, failed checks or rules requiring manual review before entering this stage.');
        }
        if (target.requiresVerifiedDocuments) {
            const missing = (await applicationChecklist(user, application, tx)).filter(item=>item.isRequired && item.status!=='VERIFIED');
            if (missing.length) throw new ApplicationError(409, `${missing.length} required document(s) need valid verification before entering this stage: ${missing.map(item=>item.name).join(', ')}.`);
        }
        const { portalStageMove } = await import('@/lib/server/portals/payments/stage-move');
        const held = await portalStageMove(tx, user.tenantId!, { applicationId }, input.stageId);
        if (held) throw new ApplicationError(409, held);
        await execute(`update "Application" set "stageId"=$3,"updatedAt"=now() where id=$1 and "tenantId"=$2`, [applicationId,user.tenantId,input.stageId],tx);
        await execute(`insert into "ApplicationStageHistory" (id,"tenantId","applicationId","fromStageId","toStageId","changedById",notes) values ($1,$2,$3,$4,$5,$6,$7)`, [randomUUID(),user.tenantId,applicationId,application.stageId,input.stageId,userIdForWrite(user),input.reason],tx);
        await execute(`insert into "AuditLog" (id,"tenantId","userId",action,"entityType","entityId",before,after,metadata,"createdAt") values ($1,$2,$3,'UPDATE','APPLICATION',$4,$5,$6,$7,now())`, [randomUUID(),user.tenantId,user.id,applicationId,JSON.stringify({stageId:application.stageId}),JSON.stringify({stageId:input.stageId}),JSON.stringify({reason:input.reason,...madeWith(user)})],tx);
        return { application: { ...application, stageId:input.stageId }, from: { id: application.stageId, name: application.stageName }, values: valueNames(written) };
}

export async function uploadApplicationDocument(user:ApplicationActor, applicationId:string, raw:unknown, data:Buffer) {
    const tenantId=user.tenantId; if(tenantId) await withUserManagementContext(tenantId,user,()=>assertStorageAvailable(tenantId,data.length)); // storage limit: refuse before writing
    await assertApplicationAccess(user,'read'); await assertApplicationAccess(user,'update');
    const { applicationUploadSchema, applicationDocumentMime } = await import('@/lib/application-document-input');
    const input=applicationUploadSchema.parse(raw);
    let contentType:string;
    try { contentType=applicationDocumentMime(data); } catch(e) { throw new ApplicationError(400,(e as Error).message); }
    const checksum=createHash('sha256').update(data).digest('hex');
    const {writePrivateFile,deletePrivateFile}=await import('@/lib/storage/file-storage');
    let storageKey:string|null=null;
    try {
        const saved=await withTransaction({id:user.id,tenantId:user.tenantId},async tx=>{
            const application=await findApplication(user,applicationId,tx,true);
            if(!application)throw new ApplicationError(404,'Application not found.');
            const previous=await queryOne<any>(`select d.id,d.name,d."checklistItemId",f.checksum from "ApplicationDocument" d join "FileObject" f on f.id=d."fileObjectId" and f."tenantId"=d."tenantId" where d."tenantId"=$1 and d."applicationId"=$2 and d."uploadedById"=$3 and d."uploadRequestKey"=$4`,[user.tenantId,applicationId,user.id,input.requestKey],tx);
            if(previous){
                if(previous.checksum!==checksum||previous.name!==input.filename||previous.checklistItemId!==input.checklistItemId)throw new ApplicationError(409,'This upload request was already used for a different file. Select the file again.');
                return {id:previous.id as string,requirement:null};
            }
            const requirement=await queryOne<{name:string}>(`select name from "ApplicationChecklist" where id=$1 and "tenantId"=$2 and "programId"=$3 and "isActive"`,[input.checklistItemId,user.tenantId,application.programId],tx);
            if(!requirement)throw new ApplicationError(400,'Choose an active checklist requirement for this program.');
            const documentId=randomUUID(),fileId=randomUUID();
            storageKey=`applications/${fileId}`;
            const file=await writePrivateFile(storageKey,data,{bucket:'application-documents',contentType});
            await execute(`insert into "FileObject" (id,"tenantId","storageDriver",bucket,"storageKey","originalFilename","contentType","byteSize",checksum,"entityType","entityId",visibility,metadata,"createdBy","createdAt","updatedAt") values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'APPLICATION_DOCUMENT',$10,'PRIVATE',$11,$12,now(),now())`,[fileId,user.tenantId,file.driver,file.bucket,file.storageKey,input.filename,contentType,file.byteSize,file.checksum,documentId,JSON.stringify({scanEngine:'none-configured'}),user.id],tx);
            await execute(`insert into "ApplicationDocument" (id,"tenantId","applicationId","checklistItemId",name,"fileStoragePath","fileObjectId","uploadedById","uploadRequestKey","uploadStatus","uploadedAt","createdAt") values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'UPLOADED',clock_timestamp(),clock_timestamp())`,[documentId,user.tenantId,applicationId,input.checklistItemId,input.filename,file.storageKey,fileId,user.id,input.requestKey],tx);
            await audit(user,'APPLICATION_DOCUMENT',documentId,{applicationId,checklistItemId:input.checklistItemId,filename:input.filename},tx);
            return {id:documentId,requirement:requirement.name};
        });
        if(saved.requirement)await startAutomations(user,'APPLICATION_DOCUMENT_UPLOADED',applicationId,{documentName:saved.requirement,documentStatus:'PENDING'});
        return {id:saved.id};
    } catch(error) {
        // Do not delete a committed file after an ambiguous connection failure.
        if(storageKey)try{const linked=await queryOne(`select id from "FileObject" where "tenantId"=$1 and "storageKey"=$2`,[user.tenantId,storageKey]);if(!linked)await deletePrivateFile(storageKey);}catch{/* Retain unconfirmed files for reconciliation. */}
        throw error;
    }
}

export async function reviewApplicationDocument(user:ApplicationActor, applicationId:string, documentId:string, raw:unknown) {
    await assertApplicationAccess(user,'read');await assertApplicationAccess(user,'manage');
    const {applicationReviewSchema}=await import('@/lib/application-document-input');
    const input=applicationReviewSchema.parse(raw);
    const {requirement,...reviewed}=await withTransaction({id:user.id,tenantId:user.tenantId},async tx=>{
        const application=await findApplication(user,applicationId,tx,true);
        if(!application)throw new ApplicationError(404,'Application not found.');
        const document=await queryOne<any>(`select d.* from "ApplicationDocument" d join "FileObject" f on f.id=d."fileObjectId" and f."tenantId"=d."tenantId" and f."entityType"='APPLICATION_DOCUMENT' and f."entityId"=d.id where d.id=$1 and d."tenantId"=$2 and d."applicationId"=$3 and d."uploadStatus"='UPLOADED'`,[documentId,user.tenantId,applicationId],tx);
        if(!document)throw new ApplicationError(404,'Uploaded document not found.');
        if(document.reviewVersion!==input.version)throw new ApplicationError(409,'This document was reviewed since you opened it. Refresh its status before reviewing again.');
        const latest=await queryOne<any>(`select id from "ApplicationDocument" where "tenantId"=$1 and "applicationId"=$2 and "checklistItemId"=$3 order by "createdAt" desc,id desc limit 1`,[user.tenantId,applicationId,document.checklistItemId],tx);
        if(latest?.id!==documentId)throw new ApplicationError(409,'A newer replacement was uploaded. Review the latest document.');
        await execute(`update "ApplicationDocument" set "verificationStatus"=$4,"rejectionReason"=$5,comments=$6,"expiryDate"=$7,"reviewerId"=$8,"verifiedAt"=case when $4='VERIFIED' then now() else null end,"reviewVersion"="reviewVersion"+1,"updatedAt"=now() where id=$1 and "tenantId"=$2 and "applicationId"=$3`,[documentId,user.tenantId,applicationId,input.status,input.status==='REJECTED'?input.rejectionReason:null,input.comments,input.expiryDate,user.id],tx);
        await execute(`insert into "AuditLog" (id,"tenantId","userId",action,"entityType","entityId",before,after,"createdAt") values ($1,$2,$3,'UPDATE','APPLICATION_DOCUMENT',$4,$5,$6,now())`,[randomUUID(),user.tenantId,user.id,documentId,JSON.stringify({verificationStatus:document.verificationStatus,reviewVersion:document.reviewVersion}),JSON.stringify(input)],tx);
        const requirement=await queryOne<{name:string}>(`select name from "ApplicationChecklist" where id=$1 and "tenantId"=$2`,[document.checklistItemId,user.tenantId],tx);
        return {id:documentId,reviewVersion:input.version+1,requirement:requirement?.name??document.name};
    });
    await startAutomations(user,'APPLICATION_DOCUMENT_REVIEWED',applicationId,{documentName:requirement,documentStatus:input.status,rejectionReason:input.status==='REJECTED'?input.rejectionReason:null});
    return reviewed;
}

export async function downloadApplicationDocument(user:ApplicationActor, applicationId:string, documentId:string) {
    const application=await getApplication(user,applicationId);
    if(!application)throw new ApplicationError(404,'Application not found.');
    // Fresh account and tenant check at the point raw data leaves the app.
    const active=await queryOne(`select u.id from "User" u join "Tenant" t on t.id=u."tenantId" where u.id=$1 and u."tenantId"=$2 and u.status='ACTIVE' and t.status<>'SUSPENDED'`,[user.id,user.tenantId]);
    if(!active)throw new ApplicationError(403,'Your account cannot download documents.');
    const file=await queryOne<any>(`select f."storageKey",f."storageDriver",f."originalFilename" from "ApplicationDocument" d join "FileObject" f on f.id=d."fileObjectId" and f."tenantId"=d."tenantId" and f."entityType"='APPLICATION_DOCUMENT' and f."entityId"=d.id where d.id=$1 and d."tenantId"=$2 and d."applicationId"=$3`,[documentId,user.tenantId,applicationId]);
    if(!file)throw new ApplicationError(404,'Document file not found.');
    const {readPrivateFile}=await import('@/lib/storage/file-storage');
    try{return {data:await readPrivateFile(file.storageKey),filename:file.originalFilename};}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')throw new ApplicationError(404,'Document file is unavailable.');throw e;}
}

export async function setApplicationDocumentReminder(user:ApplicationActor, applicationId:string, raw:unknown) {
    await assertApplicationAccess(user,'read');
    const {enabled}=z.object({enabled:z.boolean()}).parse(raw);
    return withTransaction({id:user.id,tenantId:user.tenantId},async tx=>{
        const application=await findApplication(user,applicationId,tx,true);
        if(!application)throw new ApplicationError(404,'Application not found.');
        if(application.ownerId!==user.id)throw new ApplicationError(403,'Only the application owner can opt in to reminders for themselves.');
        const result=await queryOne<any>(`insert into "ApplicationDocumentReminder" ("applicationId","tenantId","userId",enabled,"nextRunAt") values ($1,$2,$3,$4,now()+interval '24 hours') on conflict ("applicationId") do update set "lastSentAt"=case when "ApplicationDocumentReminder"."userId"=excluded."userId" then "ApplicationDocumentReminder"."lastSentAt" else null end,"userId"=excluded."userId",enabled=excluded.enabled,"nextRunAt"=case when "ApplicationDocumentReminder".enabled and excluded.enabled and "ApplicationDocumentReminder"."userId"=excluded."userId" then "ApplicationDocumentReminder"."nextRunAt" else excluded."nextRunAt" end,"updatedAt"=now() returning enabled,"nextRunAt","lastSentAt"`,[applicationId,user.tenantId,user.id,enabled],tx);
        return result;
    });
}

export async function processApplicationDocumentReminders(limit=100,now=new Date(),onlyApplicationId?:string) {
    const {queryAsSystem}=await import('@/lib/db/query');
    const {getActingUserById}=await import('@/lib/server/acting-user');
    const {isModuleEnabledForTenant}=await import('@/lib/server/module-entitlements');
    const due=await queryAsSystem<any>(`select "applicationId","tenantId","userId" from "ApplicationDocumentReminder" where enabled and "nextRunAt"<=$1 and ($3::text is null or "applicationId"=$3) order by "nextRunAt","applicationId" limit $2`,[now,Math.max(1,Math.min(500,limit)),onlyApplicationId??null]);
    let sent=0;
    for(const candidate of due){
        const user=await getActingUserById(candidate.userId);
        const moduleEnabled=await isModuleEnabledForTenant(candidate.tenantId,'PRODUCT_CATALOG');
        const delivered=await withTransaction({id:candidate.userId,tenantId:candidate.tenantId},async tx=>{
            // Same lock order as uploads/reviews and reminder settings.
            const application=await queryOne<any>(`select * from "Application" where id=$1 and "tenantId"=$2 for update`,[candidate.applicationId,candidate.tenantId],tx);
            if(!application)return false;
            const reminder=await queryOne<any>(`select * from "ApplicationDocumentReminder" where "applicationId"=$1 and "tenantId"=$2 for update`,[candidate.applicationId,candidate.tenantId],tx);
            if(!reminder?.enabled||new Date(reminder.nextRunAt)>now)return false;
            if(reminder.userId!==candidate.userId)return false;
            if(application.ownerId!==reminder.userId||!user||user.tenantId!==candidate.tenantId||!canUseApplications(user,'read')){
                await execute(`update "ApplicationDocumentReminder" set enabled=false,"updatedAt"=$2 where "applicationId"=$1`,[application.id,now],tx);return false;
            }
            const next=new Date(now.valueOf()+24*60*60*1000);
            await execute(`update "ApplicationDocumentReminder" set "nextRunAt"=$3,"updatedAt"=$4 where "applicationId"=$1 and "tenantId"=$2`,[application.id,candidate.tenantId,next,now],tx);
            const target=await queryOne<any>(`select u.status,u.preferences,t.status as "tenantStatus" from "User" u join "Tenant" t on t.id=u."tenantId" where u.id=$1 and u."tenantId"=$2`,[candidate.userId,candidate.tenantId],tx);
            if(!target||target.status!=='ACTIVE'||target.tenantStatus==='SUSPENDED'||!moduleEnabled)return false;
            if(target.preferences?.notifications?.mutedCategories?.includes('APPLICATIONS'))return false;
            const stage=await queryOne<any>(`select "isClosed","isWon" from "ApplicationStage" where id=$1 and "tenantId"=$2`,[application.stageId,candidate.tenantId],tx);
            if(!stage||stage.isClosed||stage.isWon)return false;
            const outstanding=(await applicationChecklist(user,application,tx)).filter(item=>item.isRequired&&item.status!=='VERIFIED');
            if(!outstanding.length)return false;
            await execute(`insert into "Notification" (id,"tenantId","userId",title,message,data,category,"isRead","createdAt") values ($1,$2,$3,$4,$5,$6,'APPLICATIONS',false,$7)`,[randomUUID(),candidate.tenantId,candidate.userId,'Application documents need attention',`${application.applicationNumber}: ${outstanding.length} required document(s) are missing, awaiting verification, rejected or expired.`,JSON.stringify({entityType:'APPLICATION',entityId:application.id,applicationId:application.id,type:'APPLICATION_DOCUMENT_REMINDER'}),now],tx);
            await execute(`update "ApplicationDocumentReminder" set "lastSentAt"=$3 where "applicationId"=$1 and "tenantId"=$2`,[application.id,candidate.tenantId,now],tx);
            return true;
        });
        if(delivered)sent++;
    }
    return {checked:due.length,sent};
}

export async function getApplicationEligibility(user:ApplicationActor,applicationId:string) {
    const application=await getApplication(user,applicationId);
    if(!application)throw new ApplicationError(404,'Application not found.');
    return evaluateSavedApplicationEligibility(user,application);
}

// Stage transitions call this inside the existing application lock so facts and stage
// changes serialize. Catalog rules are evaluated at the time this query executes.
async function evaluateSavedApplicationEligibility(user:ApplicationActor,application:any,tx?:Queryable) {
    const applicationId=application.id;
    const {eligibilityFactsSchema,evaluateApplicationEligibility}=await import('@/lib/application-eligibility');
    const row=await queryOne<any>(`select "eligibilityFacts","eligibilityVersion" from "Application" where id=$1 and "tenantId"=$2`,[applicationId,user.tenantId],tx);
    if(!row)throw new ApplicationError(404,'Application not found.');
    const facts=eligibilityFactsSchema.parse(row.eligibilityFacts);
    const rules=await query<any>(`select id,name,"minEducationLevel","minPercentage","requiredEntranceExam",criteria from "EligibilityRule" where "tenantId"=$1 and "programId"=$2 and "isActive" and ("courseId" is null or "courseId"=$3) order by "createdAt",id`,[user.tenantId,application.programId,application.courseId],tx);
    return {facts,version:row.eligibilityVersion,evaluation:evaluateApplicationEligibility(facts,rules)};
}

export async function saveApplicationEligibility(user:ApplicationActor,applicationId:string,raw:unknown) {
    await assertApplicationAccess(user,'read');await assertApplicationAccess(user,'update');
    const {eligibilityFactsSchema}=await import('@/lib/application-eligibility');
    const input=z.object({version:z.number().int().min(0),facts:eligibilityFactsSchema}).parse(raw);
    const saved=await withTransaction({id:user.id,tenantId:user.tenantId},async tx=>{
        if(!await findApplication(user,applicationId,tx,true))throw new ApplicationError(404,'Application not found.');
        const previous=await queryOne<any>(`select "eligibilityFacts","eligibilityVersion" from "Application" where id=$1 and "tenantId"=$2`,[applicationId,user.tenantId],tx);
        if(previous.eligibilityVersion!==input.version)throw new ApplicationError(409,'Eligibility information changed since you opened it. Discard and reload before editing again.');
        await execute(`update "Application" set "eligibilityFacts"=$3,"eligibilityVersion"="eligibilityVersion"+1,"updatedAt"=now() where id=$1 and "tenantId"=$2`,[applicationId,user.tenantId,JSON.stringify(input.facts)],tx);
        await execute(`insert into "AuditLog" (id,"tenantId","userId",action,"entityType","entityId",before,after,"createdAt") values ($1,$2,$3,'UPDATE','APPLICATION',$4,$5,$6,now())`,[randomUUID(),user.tenantId,user.id,applicationId,JSON.stringify({eligibilityFacts:previous.eligibilityFacts}),JSON.stringify({eligibilityFacts:input.facts})],tx);
        return {version:input.version+1,changed:JSON.stringify(previous.eligibilityFacts)!==JSON.stringify(input.facts)};
    });
    if(saved.changed)await startChanged(user,applicationId,['eligibility']);
    return {version:saved.version};
}
