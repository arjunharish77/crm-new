import { importLines } from "@/lib/import-lines";
import { randomUUID } from "crypto";
import { z } from "zod";
import { APPLICATION_IMPORT_ROWS, APPLICATION_IMPORT_UNDO_DAYS, readImportDay, readImportField, type ApplicationImportCheck, type ApplicationImportField, type ApplicationImportRow, type RecentApplicationImport } from "@/lib/application-import";
import { canUseApplications, type ApplicationActor } from "@/lib/application-access";
import { formatApplicationNumber, sequenceOf, type ApplicationNumberRule } from "@/lib/application-numbering";
import { auditMetadataFor, userIdForWrite, type ChangeSource } from "@/lib/change-source";
import { execute, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { phoneInputText, phoneKey, PhoneValidationError } from "@/lib/phone";
import { ApplicationError, applicationNumberFormats, applicationNumberRule, assertApplicationAccess } from "@/lib/repositories/applications-postgres";
import { getActingUserById } from "@/lib/server/acting-user";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { isFieldHidden, maskLinkedColumns } from "@/lib/server/record-privacy";
import { fieldRuleModeFor } from "@/lib/server/field-rules";
import { describeFieldRuleErrors, type NewOption } from "@/lib/field-rules";
import { plannedOptions } from "@/lib/new-options";
import { addNewOptions } from "@/lib/server/new-options";
import { fieldPermissionMap } from "@/lib/field-permission-map";
import { checkCustomFieldWrite, customFieldCheckContext, listCustomFieldDefinitions, type CustomFieldDefinition } from "@/lib/repositories/custom-field-values-postgres";
import { applicationFieldLabels, insertImportedValues } from "@/lib/server/application-fields";
import { startOfWorkspaceDay, workspaceDay } from "@/lib/server/reports/period";
import { LEAD_PHONE_DIGITS_SQL } from "@/lib/server/telephony-lead-match";

// Applications kept somewhere else until now, from a CSV file (27 Dec 2026). For admins. Each row is one application of
// a lead that is already in the CRM. Every row is checked and shown before anything is saved; rows with a problem are
// left out. No automation starts and nobody is told: these applications are not news.

type Importer = ApplicationActor & { changeSource?: ChangeSource | null };
const cell = (most: number) => z.string().max(most).default("");
const rowsSchema = z.array(z.object({ phone: cell(60), email: cell(320), program: cell(300), university: cell(300), stage: cell(200), course: cell(300), intake: cell(300), owner: cell(320), number: cell(200), created: cell(60), fields: z.record(z.string().max(80), z.string().max(5000)).default({}) }))
    .min(1, "The file has no rows.").max(APPLICATION_IMPORT_ROWS, `A file can have up to ${APPLICATION_IMPORT_ROWS.toLocaleString("en-IN")} rows. Split it into smaller ones.`);

const plain = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();
const plainEmail = (text: string) => text.replace(/[\s\u00a0\u200b\ufeff]+/g, "").toLowerCase();
const OWN_NUMBER = /^[\p{L}\p{N}](?:[\p{L}\p{N} /_.#()-]{0,58}[\p{L}\p{N})])?$/u;
const lockName = (tenantId: string | null) => `application-import:${tenantId}`;

type Lead = { id: string; name: string | null; ownerId: string | null; phoneDigits: string | null; emailKey: string | null };
type Named = { id: string; programId: string; name: string; isActive: boolean };
type Program = { id: string; name: string; universityId: string; universityName: string; isActive: boolean };
type Stage = { id: string; programId: string; name: string; entry: boolean };
type Ready = { row: number; values: Record<string, unknown>; leadId: string; programId: string; universityId: string; stageId: string; courseId: string | null; intakeId: string | null; ownerId: string; opportunityId: string | null; opportunityTypeId: string | null; number: string | null; createdAt: string | null };

const groupBy = <T,>(items: T[], key: (item: T) => string | null) => {
    const groups = new Map<string, T[]>();
    for (const item of items) { const name = key(item); if (name !== null) groups.set(name, [...(groups.get(name) ?? []), item]); }
    return groups;
};

type Person = { id: string; email: string; name: string; able: boolean; active: boolean };
/** The people named in the file and the leads' owners, with whether they can use applications. */
async function readPeople(tenantId: string, found: Array<{ id: string; email: string; status: string }>, known: Map<string, Person>) {
    const unread = found.filter((person) => !known.has(person.id));
    for (let from = 0; from < unread.length; from += 5) {
        await Promise.all(unread.slice(from, from + 5).map(async ({ id, email, status }) => {
            const person: any = await getActingUserById(id);
            const active = status === "ACTIVE" && person?.tenantId === tenantId;
            known.set(id, { id, email, name: person?.name || email, active, able: active && canUseApplications(person, "read") });
        }));
    }
}

/** Checks what the file has for the fields of one programme, and gives it as it is stored. Keys and choices are asked once per programme. */
function fieldReader(user: Importer, tx?: Queryable) {
    // An import is held to the field rules like every other writer from outside, and its new values may become options.
    const writer = { ...user, changeSource: { kind: "IMPORT" as const }, newOptions: [] as NewOption[] };
    const access = fieldPermissionMap(user as any, "applications");
    const known = new Map<string, Promise<{ definitions: CustomFieldDefinition[]; context: Awaited<ReturnType<typeof customFieldCheckContext>> }>>();
    return async (programId: string, input: Record<string, string>): Promise<{ values: Record<string, unknown>; newOptions: NewOption[]; definitions: CustomFieldDefinition[] } | { problem: string }> => {
        if (!Object.keys(input).length) return { values: {}, newOptions: [], definitions: [] };
        if (!known.has(programId)) known.set(programId, (async () => {
            const definitions = await listCustomFieldDefinitions(user.tenantId!, "APPLICATION", programId, tx);
            return { definitions, context: await customFieldCheckContext(user.tenantId!, definitions, tx) };
        })());
        const { definitions, context } = await known.get(programId)!;
        const mine = definitions.filter((field) => field.key in input && access[field.key] !== "hidden" && access[field.key] !== "readonly");
        const values: Record<string, unknown> = {};
        for (const field of mine) {
            const read = readImportField(field, input[field.key]);
            if ("problem" in read) return read;
            if (read.value !== null) values[field.key] = read.value;
        }
        try {
            const { refusal, after, newOptions = [] } = checkCustomFieldWrite({ definitions, values, current: {}, mode: fieldRuleModeFor(writer as any, "applications"), ...context });
            return refusal ? { problem: describeFieldRuleErrors(definitions, refusal.errors) } : { values: after, newOptions, definitions };
        } catch (error) {
            if (error instanceof PhoneValidationError) return { problem: "One of the phone numbers in your own fields isn't a phone number" };
            if (error instanceof Error && error.message === "CUSTOM_FIELD_VALUE_INVALID") return { problem: "A value in one of your own fields is of the wrong kind" };
            throw error;
        }
    };
}

/** `tx`: the check made while saving. It knows the people from the check before it, so it needs no second connection. */
async function check(user: Importer, input: unknown, people: Map<string, Person>, lines: unknown, tx?: Queryable): Promise<{ result: ApplicationImportCheck; ready: Ready[]; news: NewOption[] }> {
    const parsed = rowsSchema.safeParse(input);
    if (!parsed.success) {
        const { path, message, code } = parsed.error.issues[0];
        throw new ApplicationError(400, code === "too_big" && path.length === 2 ? `Row ${Number(path[0]) + 2}: the ${String(path[1])} is too long.` : path.length ? "The file couldn't be read. Choose it again." : code === "invalid_type" ? "The file couldn't be read. Choose it again." : message);
    }
    const cells = parsed.data;
    const places = importLines(lines, cells.length);
    const tenantId = user.tenantId as string;
    const phoneHidden = isFieldHidden(user as any, "leads", "phone"), emailHidden = isFieldHidden(user as any, "leads", "email");
    const country = await getTenantPhoneCountry(tenantId, tx);
    const timeZone = await getTenantTimeZone(tenantId, tx);
    const today = workspaceDay(new Date(), timeZone);
    const digitsOf = (text: string) => phoneKey(phoneInputText(text), country)?.replace(/\D/g, "") ?? null;
    const phones = cells.map((row) => (row.phone.trim() && !phoneHidden ? digitsOf(row.phone) : null));
    const emails = cells.map((row) => (emailHidden ? "" : plainEmail(row.email)));

    const programs = await query<Program>(`select p.id, p.name, p."universityId", u.name as "universityName", (p."isActive" and u."isActive") as "isActive" from "Program" p join "University" u on u.id = p."universityId" and u."tenantId" = p."tenantId" where p."tenantId" = $1`, [tenantId], tx);
    const stages = await query<Stage>(`select id, "programId", name, not ("isClosed" or "isWon" or "requiresVerifiedDocuments" or "requiresEligibility") as entry from "ApplicationStage" where "tenantId" = $1 order by "order", name, id`, [tenantId], tx);
    const courses = await query<Named>(`select id, "programId", name, "isActive" from "Course" where "tenantId" = $1`, [tenantId], tx);
    const intakes = await query<Named>(`select id, "programId", name, "isActive" from "Intake" where "tenantId" = $1`, [tenantId], tx);
    const leadRows = await query<Lead>(`select id, name, "ownerId", ${LEAD_PHONE_DIGITS_SQL} as "phoneDigits", lower(btrim(email)) as "emailKey" from "Lead"
        where "tenantId" = $1 and "deletedAt" is null and "mergedIntoId" is null and (${LEAD_PHONE_DIGITS_SQL} = any($2::text[]) or lower(btrim(email)) = any($3::text[])) order by "createdAt", id`,
        [tenantId, [...new Set(phones.filter(Boolean))], [...new Set(emails.filter(Boolean))]], tx);
    const leads = maskLinkedColumns(user as any, leadRows, { lead: { name: "name" } });
    const byPhone = groupBy(leads, (lead) => lead.phoneDigits), byEmail = groupBy(leads, (lead) => lead.emailKey);
    const leadIds = leads.map((lead) => lead.id);
    const existing = await query<{ leadId: string; programId: string; intakeId: string | null; number: string }>(`select "leadId", "programId", "intakeId", "applicationNumber" as number from "Application" where "tenantId" = $1 and "leadId" = any($2::text[])`, [tenantId, leadIds], tx);
    const appliedTo = groupBy(existing, (item) => `${item.leadId}:${item.programId}`);
    const taken = new Set((await query<{ number: string }>(`select lower("applicationNumber") as number from "Application" where "tenantId" = $1 and lower("applicationNumber") = any($2::text[])`, [tenantId, cells.map((row) => plain(row.number)).filter(Boolean)], tx)).map((item) => item.number));
    const deals = groupBy(maskLinkedColumns(user as any, await query<{ id: string; leadId: string; programId: string; opportunityTypeId: string; title: string | null }>(`select o.id, o."leadId", t."programId", o."opportunityTypeId", o.title from "Opportunity" o
        join "OpportunityType" t on t.id = o."opportunityTypeId" and t."tenantId" = o."tenantId" join "StageDefinition" s on s.id = o."stageId" and s."tenantId" = o."tenantId"
        where o."tenantId" = $1 and o."leadId" = any($2::text[]) and t."programId" is not null and o."deletedAt" is null and o."mergedIntoId" is null and not s."isClosed"`, [tenantId, leadIds], tx), { opportunity: { title: "title" }, opportunityType: "opportunityTypeId" }), (deal) => `${deal.leadId}:${deal.programId}`);

    const found = await query<{ id: string; email: string; status: string }>(`select id, lower(btrim(email)) as email, status from "User" where "tenantId" = $1 and "deletedAt" is null and (lower(btrim(email)) = any($2::text[]) or id = any($3::text[]))`,
        [tenantId, [...new Set(cells.map((row) => plainEmail(row.owner)).filter(Boolean))], [...new Set(leads.map((lead) => lead.ownerId).filter(Boolean))]], tx);
    if (!tx) await readPeople(tenantId, found, people);
    const idOfEmail = new Map(found.map((person) => [person.email, person.id]));

    const programsByName = groupBy(programs, (program) => plain(program.name));
    const inProgram = <T extends { programId: string; name: string }>(items: T[]) => groupBy(items, (item) => `${item.programId}:${plain(item.name)}`);
    const stagesByName = inProgram(stages), coursesByName = inProgram(courses), intakesByName = inProgram(intakes);
    const usedNumbers = new Map<string, number>(), usedLeads = new Map<string, Array<{ intakeId: string | null; row: number }>>();
    const ready: Ready[] = [];
    const news: NewOption[] = [], newsFields = new Map<string, CustomFieldDefinition>();
    const readFields = fieldReader(user, tx);
    const rows: ApplicationImportRow[] = [];
    for (const [index, row] of cells.entries()) rows.push(await checkRow(row, index));
    return { result: { rows, ready: ready.length, problems: rows.length - ready.length, newOptions: plannedOptions([...newsFields.values()], news) }, ready, news };

    async function checkRow(row: (typeof cells)[number], index: number): Promise<ApplicationImportRow> {
        const place = places[index];
        const shown: ApplicationImportRow = {
            row: place, contact: [phoneHidden ? "" : phoneInputText(row.phone).trim(), emailHidden ? "" : row.email.trim()].filter(Boolean).join(", "), applicant: null, program: row.program.trim(), stage: row.stage.trim(),
            intake: row.intake.trim(), owner: row.owner.trim(), number: row.number.trim() || null, created: row.created.trim() || null, opportunity: null, fields: 0, problem: null,
        };
        const no = (problem: string) => ({ ...shown, problem });
        if (!row.phone.trim() && !row.email.trim()) return no("There is no phone or email to find the lead by");
        if ((row.phone.trim() && phoneHidden) || (row.email.trim() && emailHidden)) return no("You can't see this field of leads, so a lead can't be found by it");
        if (row.phone.trim() && !phones[index]) return no("This isn't a phone number");
        const withPhone = phones[index] ? byPhone.get(phones[index]!) ?? [] : null, withEmail = emails[index] ? byEmail.get(emails[index]) ?? [] : null;
        const both = withPhone?.length && withEmail?.length ? withPhone.filter((lead) => withEmail.includes(lead)) : null;
        if (both && !both.length) return no("The phone and the email belong to different leads");
        const matches = both ?? [...(withPhone ?? []), ...(withEmail ?? [])];
        if (!matches.length) return no("No lead has this phone or email. Import the lead first");
        if (matches.length > 1) return no(`${matches.length} leads have this ${both ? "phone and email" : withPhone?.length ? "phone" : "email"}. Merge them, or give both the phone and the email`);
        const lead = matches[0];
        shown.applicant = lead.name || "Lead without a name";

        if (!row.program.trim()) return no("There is no program");
        const same = (programsByName.get(plain(row.program)) ?? []).filter((item) => !row.university.trim() || plain(item.universityName) === plain(row.university));
        if (!same.length) return no(row.university.trim() && programsByName.has(plain(row.program)) ? "This university has no program with this name" : "There is no program with this name in the catalog");
        const open = same.filter((item) => item.isActive);
        if (!open.length) return no("This program is switched off in the catalog");
        if (open.length > 1) return no("Several universities have this program. Add a university column");
        const program = open[0];
        shown.program = program.name;
        const pick = <T extends { id: string; isActive?: boolean }>(list: Map<string, T[]>, name: string) => { const found = list.get(`${program.id}:${plain(name)}`) ?? []; return found.find((item) => item.isActive !== false) ?? found[0] ?? null; };
        const stage = row.stage.trim() ? pick(stagesByName, row.stage) : stages.find((item) => item.programId === program.id && item.entry) ?? null;
        if (!stage) return no(row.stage.trim() ? "This program has no stage with this name" : "This program has no open stage to start in. Write a stage");
        shown.stage = stage.name;
        const course = row.course.trim() ? pick(coursesByName, row.course) : null;
        if (row.course.trim() && !course) return no("This program has no course with this name");
        if (course && !course.isActive) return no("This course is switched off in the catalog");
        const intake = row.intake.trim() ? pick(intakesByName, row.intake) : null;
        if (row.intake.trim() && !intake) return no("This program has no intake with this name");
        if (intake && !intake.isActive) return no("This intake is switched off in the catalog");
        if (intake) shown.intake = intake.name;

        const asked = row.owner.trim() ? people.get(idOfEmail.get(plainEmail(row.owner)) ?? "") ?? null : null;
        if (row.owner.trim() && !asked) return no("Nobody here has the owner's email");
        if (asked && !asked.active) return no("The owner's account isn't active");
        if (asked && !asked.able) return no("The owner's role has no access to applications");
        const leadOwner = lead.ownerId ? people.get(lead.ownerId) ?? null : null;
        const owner = asked ?? (leadOwner?.able ? leadOwner : null);
        shown.owner = owner?.name ?? "You";

        let createdAt: string | null = null;
        if (row.created.trim()) {
            const day = readImportDay(row.created);
            if (!day) return no('Write the date like "2026-06-30" or "30/06/2026"');
            if (day > today) return no("The date is in the future");
            createdAt = day === today ? null : startOfWorkspaceDay(day, timeZone).toISOString();
            shown.created = day;
        }
        const number = row.number.trim().replace(/\s+/g, " ") || null;
        if (number && !OWN_NUMBER.test(number)) return no("An application number has up to 60 letters, digits, spaces and - / _ . # ( )");
        if (number && taken.has(plain(number))) return no("Another application already has this number");
        if (number && usedNumbers.has(plain(number))) return no(`Row ${usedNumbers.get(plain(number))} already has this number`);

        // Without an intake nobody can tell two applications for one program apart.
        const key = `${lead.id}:${program.id}`;
        const alike = (item: { intakeId: string | null }) => !item.intakeId || !intake || item.intakeId === intake.id;
        const there = (appliedTo.get(key) ?? []).find(alike);
        if (there) return no(`This lead already has an application for this program: ${there.number}`);
        const earlier = (usedLeads.get(key) ?? []).find(alike);
        if (earlier) return no(`Row ${earlier.row} is already this lead's application for this program`);

        const own = await readFields(program.id, row.fields);
        if ("problem" in own) return no(own.problem);
        shown.fields = Object.keys(own.values).length;
        if (own.newOptions.length) { news.push(...own.newOptions); for (const field of own.definitions) newsFields.set(field.id, field); }

        if (number) usedNumbers.set(plain(number), place);
        usedLeads.set(key, [...(usedLeads.get(key) ?? []), { intakeId: intake?.id ?? null, row: place }]);
        const deal = deals.get(key)?.length === 1 ? deals.get(key)![0] : null;
        if (deal) shown.opportunity = deal.title || "Opportunity";
        ready.push({ row: place, values: own.values, leadId: lead.id, programId: program.id, universityId: program.universityId, stageId: stage.id, courseId: course?.id ?? null, intakeId: intake?.id ?? null, ownerId: owner?.id ?? user.id, opportunityId: deal?.id ?? null, opportunityTypeId: deal?.opportunityTypeId ?? null, number, createdAt });
        return shown;
    }
}

async function assertImporter(user: Importer) {
    await assertApplicationAccess(user, "manage");
    if (!user.isTenantAdmin && !user.isPlatformAdmin) throw new ApplicationError(403, "Only admins can import applications.");
}

export async function checkApplicationImport(user: Importer, rows: unknown, lines?: unknown): Promise<ApplicationImportCheck> {
    await assertImporter(user);
    return (await check(user, rows, new Map(), lines)).result;
}

/** A number for each row without its own, from the rule that row would get; imported numbers in a rule's own form move the counter past them. */
async function giveNumbers(tenantId: string, ready: Ready[], tx: Queryable): Promise<Map<number, string>> {
    const formats = await applicationNumberFormats(tenantId, tx);
    // The question itself is kept, so a thousand rows of one program ask it once.
    const rules = new Map<string, Promise<ApplicationNumberRule>>();
    const ruleOf = (item: Ready) => {
        const key = `${item.universityId}:${item.opportunityTypeId}:${item.intakeId}`;
        if (!rules.has(key)) rules.set(key, applicationNumberRule(tenantId, item, tx));
        return rules.get(key)!;
    };
    const numbers = new Map<number, string>();
    let highest = 0;
    for (const item of ready) {
        if (!item.number) continue;
        numbers.set(item.row, item.number);
        highest = Math.max(highest, ...formats.map((rule) => sequenceOf(rule, item.number!)));
    }
    const step = async (count: number) => Number((await queryOne<{ value: string }>(`insert into "ApplicationNumberCounter" ("tenantId", value) values ($1, $2::bigint + $3::bigint) on conflict ("tenantId") do update set value = greatest("ApplicationNumberCounter".value, $2::bigint) + $3::bigint returning value::text`, [tenantId, highest, count], tx))!.value);
    let waiting = ready.filter((item) => !item.number);
    if (!waiting.length && highest) await step(0);
    const used = new Set([...numbers.values()].map(plain));
    for (let attempt = 0; waiting.length && attempt < 20; attempt++) {
        const first = await step(waiting.length) - waiting.length + 1;
        const made = await Promise.all(waiting.map(async (item, index) => ({ item, number: formatApplicationNumber(await ruleOf(item), String(first + index), new Date()) })));
        const taken = new Set((await query<{ number: string }>(`select lower("applicationNumber") as number from "Application" where "tenantId" = $1 and lower("applicationNumber") = any($2::text[])`, [tenantId, made.map((entry) => plain(entry.number))], tx)).map((entry) => entry.number));
        waiting = [];
        for (const { item, number } of made) {
            if (taken.has(plain(number)) || used.has(plain(number))) { waiting.push(item); continue; }
            used.add(plain(number));
            numbers.set(item.row, number);
        }
    }
    if (waiting.length) throw new ApplicationError(409, "Numbering rules conflict with existing numbers. Review them, then import again.");
    return numbers;
}

/** Saves the rows that have no problem, all of them or none. */
export async function applyApplicationImport(user: Importer, input: unknown, fileName: unknown, lines?: unknown): Promise<ApplicationImportCheck & { importId: string }> {
    await assertImporter(user);
    const tenantId = user.tenantId as string;
    const importId = randomUUID();
    const metadata = { ...auditMetadataFor(user), importId };
    const people = new Map<string, Person>();
    await check(user, input, people, lines);
    let news: NewOption[] = [];
    try {
        const saved = await withTransaction({ id: user.id, tenantId }, async (tx) => {
            await query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [lockName(tenantId)], tx);
            const { result, ready, ...found } = await check(user, input, people, lines, tx as Queryable);
            news = found.news;
            if (!ready.length) throw new ApplicationError(400, "No row can be saved. Correct the file and choose it again.");
            const numbers = await giveNumbers(tenantId, ready, tx as Queryable);
            const records = ready.map((item) => ({ ...item, id: randomUUID(), historyId: randomUUID(), auditId: randomUUID(), applicationNumber: numbers.get(item.row)!, requestKey: `import:${importId}:${item.row}`, after: { applicationNumber: numbers.get(item.row)!, programId: item.programId, ownerId: item.ownerId } }));
            const source = `jsonb_to_recordset($1::jsonb) as r(id text, "historyId" text, "auditId" text, "applicationNumber" text, "leadId" text, "opportunityId" text, "programId" text, "courseId" text, "intakeId" text, "stageId" text, "ownerId" text, "requestKey" text, "createdAt" timestamptz, after jsonb)`;
            const data = JSON.stringify(records);
            await execute(`insert into "Application" (id, "tenantId", "applicationNumber", "leadId", "opportunityId", "programId", "courseId", "intakeId", "stageId", "ownerId", "createdBy", "requestKey", "requestHash", "createdAt")
                select r.id, $2, r."applicationNumber", r."leadId", r."opportunityId", r."programId", r."courseId", r."intakeId", r."stageId", r."ownerId", $3, r."requestKey", 'import', coalesce(r."createdAt", now()) from ${source}`, [data, tenantId, user.id], tx as Queryable);
            await execute(`insert into "ApplicationStageHistory" (id, "tenantId", "applicationId", "toStageId", "changedById", notes) select r."historyId", $2, r.id, r."stageId", $3, 'Imported from a file' from ${source}`, [data, tenantId, userIdForWrite(user)], tx as Queryable);
            await execute(`insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", after, metadata, "createdAt") select r."auditId", $2, $3, 'CREATE', 'APPLICATION', r.id, r.after, $4::jsonb, now() from ${source}`, [data, tenantId, user.id, JSON.stringify(metadata)], tx as Queryable);
            await insertImportedValues(tenantId, records, tx as Queryable);
            // An application of last year isn't this month's result of anybody's target.
            await execute(`update "RecordHistory" h set at = r."createdAt" from ${source} where h."tenantId" = $2 and h."recordType" = 'APPLICATION' and h."recordId" = r.id and r."createdAt" is not null`, [data, tenantId], tx as Queryable);
            await execute(`insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", after, metadata, "createdAt") values ($1, $2, $3, 'IMPORT', 'APPLICATION_IMPORT', $4, $5, $6, now())`,
                [randomUUID(), tenantId, user.id, importId, JSON.stringify({ created: ready.length, leftOut: result.problems, fileName: typeof fileName === "string" ? fileName.slice(0, 200) : null }), JSON.stringify(auditMetadataFor(user) ?? {})], tx as Queryable);
            return { ...result, rows: result.rows.map((row) => (row.problem ? row : { ...row, number: numbers.get(row.row) ?? row.number })), importId };
        });
        await addNewOptions({ ...user, tenantId, changeSource: { kind: "IMPORT", id: importId, label: typeof fileName === "string" ? fileName.slice(0, 200) : null }, newOptions: news });
        return saved;
    } catch (error: any) {
        if (error?.code === "23505" && /applicationNumber/.test(`${error.message} ${error.cause?.error?.constraint}`)) throw new ApplicationError(409, "Somebody created an application with one of these numbers just now. Choose the file again.");
        throw error;
    }
}

// Nobody worked on it since: no change, no other stage, no document, reminder or eligibility answer.
const UNTOUCHED = `a."eligibilityVersion" = 0 and not exists (select 1 from "ApplicationDocument" d where d."applicationId" = a.id) and not exists (select 1 from "ApplicationDocumentReminder" m where m."applicationId" = a.id)
    and (select count(*) = 1 and max(h."changedAt") = a."updatedAt" from "ApplicationStageHistory" h where h."applicationId" = a.id)`;
const OF_IMPORT = `a."tenantId" = $1 and a."requestKey" like 'import:%'`;

/** The workspace's own fields that a column can fill: those this admin may change, whatever their programme. */
export async function applicationImportFields(user: Importer): Promise<ApplicationImportField[]> {
    await assertImporter(user);
    const access = fieldPermissionMap(user as any, "applications");
    return (await applicationFieldLabels(user)).filter((field) => access[field.key] !== "readonly").map(({ key, label }) => ({ key, label }));
}

/** The last imports, with how many of each one's applications can still be taken back. */
export async function recentApplicationImports(user: Importer): Promise<RecentApplicationImport[]> {
    await assertImporter(user);
    const rows = await query<RecentApplicationImport>(`with imports as (
            select l."entityId" as id, l.after->>'fileName' as "fileName", l."userId", l."createdAt" as at, coalesce((l.after->>'created')::int, 0) as created from "AuditLog" l
            where l."tenantId" = $1 and l."entityType" = 'APPLICATION_IMPORT' and l.action = 'IMPORT' and l."createdAt" > now() - make_interval(days => $2) order by l."createdAt" desc limit 10
        ), standing as (select split_part(a."requestKey", ':', 2) as id, count(*)::int as free from "Application" a where ${OF_IMPORT} and split_part(a."requestKey", ':', 2) in (select id from imports) and ${UNTOUCHED} group by 1)
        select i.id, i."fileName", u.name as by, i.at, i.created, coalesce(s.free, 0) as "canUndo" from imports i left join standing s on s.id = i.id left join "User" u on u.id = i."userId" and u."tenantId" = $1 order by i.at desc`, [user.tenantId, APPLICATION_IMPORT_UNDO_DAYS]);
    return rows.map((row) => ({ ...row, at: new Date(row.at).toISOString() }));
}

/** Deletes what an import created, except what somebody worked on since. */
export async function undoApplicationImport(user: Importer, importId: string): Promise<{ removed: number; kept: number }> {
    await assertImporter(user);
    return withTransaction({ id: user.id, tenantId: user.tenantId }, async (tx) => {
        await query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [lockName(user.tenantId)], tx);
        const made = await queryOne(`select 1 as found from "AuditLog" where "tenantId" = $1 and "entityType" = 'APPLICATION_IMPORT' and action = 'IMPORT' and "entityId" = $2 and "createdAt" > now() - make_interval(days => $3)`, [user.tenantId, importId, APPLICATION_IMPORT_UNDO_DAYS], tx);
        if (!made) throw new ApplicationError(404, `This import isn't there, or is older than ${APPLICATION_IMPORT_UNDO_DAYS} days.`);
        const mine = `${OF_IMPORT} and split_part(a."requestKey", ':', 2) = $2`;
        // Locked first, so somebody saving one of them right now is either seen or waits.
        const all = await query<{ id: string }>(`select a.id from "Application" a where ${mine} order by a.id for update`, [user.tenantId, importId], tx);
        const gone = await query<{ id: string }>(`delete from "Application" a where ${mine} and ${UNTOUCHED} returning a.id`, [user.tenantId, importId], tx);
        // Its values have no link to it in the database that would take them along.
        if (gone.length) await execute(`delete from "CustomFieldValue" where "tenantId" = $1 and "objectType" = 'APPLICATION' and "recordId" = any($2::text[])`, [user.tenantId, gone.map((row) => row.id)], tx);
        const answer = { removed: gone.length, kept: all.length - gone.length };
        if (answer.removed) await execute(`insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", after, metadata, "createdAt") values ($1, $2, $3, 'UNDO_IMPORT', 'APPLICATION_IMPORT', $4, $5, $6, now())`,
            [randomUUID(), user.tenantId, user.id, importId, JSON.stringify(answer), JSON.stringify(auditMetadataFor(user) ?? {})], tx);
        return answer;
    });
}
