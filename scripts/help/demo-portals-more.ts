import { randomBytes, randomUUID } from "crypto";
import { runWithTenantContext } from "../../src/lib/db/tenant-context";
import { withTransaction } from "../../src/lib/db/transaction";
import { newId } from "../../src/lib/portals/blocks";
import type { PortalDocument } from "../../src/lib/portals/document";
import type { Answers } from "../../src/lib/portals/forms";
import { atMinute, dayOf, nextDay, weekdayOf, whenText } from "../../src/lib/portals/interviews";
import type { NewsBlank, NewsKind, NewsValue, PhoneNews } from "../../src/lib/portals/news";
import { starterDocument } from "../../src/lib/portals/starters";
import { saveApplicationFields } from "../../src/lib/repositories/applications-postgres";
import { getCurrentUserById } from "../../src/lib/repositories/auth-admin-postgres";
import { updateCatalogEntityForTenant } from "../../src/lib/repositories/catalog-postgres";
import { createCustomFieldForTenant } from "../../src/lib/server/admin-modules";
import { endInterview, latestInterview, usualLink, writeTime } from "../../src/lib/server/portals/interviews";
import { addTimes, saveInterviewer } from "../../src/lib/server/portals/interviews-staff";
import { newsTemplates } from "../../src/lib/server/portals/news";
import { chargesForSubmission } from "../../src/lib/server/portals/payments";
import * as desk from "../../src/lib/server/portals/payments/desk";
import { siteForPortal, type AccountRow } from "../../src/lib/server/portals/site";
import * as store from "../../src/lib/server/portals/store";
import { addEvent, submissionById } from "../../src/lib/server/portals/submission-row";
import { saveAnswers, sendIn, startSubmission } from "../../src/lib/server/portals/submissions";
import { accountById } from "../../src/lib/server/portals/sync";
import { sql } from "../demo/db";
import type { DemoPersonKey } from "../demo/people";
import { HELP_WORKSPACE } from "./demo-names";

const ZONE = "Asia/Kolkata";

// More for the portal "Admissions" of demo-portals.ts: fields of applications, interviews, messages by SMS and WhatsApp,
// fields people see, a page with everything on it, a step that waits for a fee, and enough people for its results.
// Every part looks at what is there already, so it can run again. No message is ever sent: bookings are written without news.
const tenantId = HELP_WORKSPACE.id, STAFF = HELP_WORKSPACE.people!;
type Staff = Exclude<DemoPersonKey, "partner">;
const HOUR = 60;

export async function addPortalsMore() {
    process.env.FILE_SCANNER = "test";
    const users = await sql<{ id: string; email: string; roleId: string | null }>(`select id, email, "roleId" from "User" where "tenantId" = $1`, [tenantId]);
    const person = (who: Staff) => users.find((user) => user.email === STAFF[who].email)!;
    const as = <T>(who: Staff, work: (user: any) => Promise<T>) => runWithTenantContext({ tenantId, userId: person(who).id, roleId: person(who).roleId }, async () => work(await getCurrentUserById(person(who).id)));
    const visiting = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId, userId: null, roleId: null }, work);
    const [found] = await sql<{ id: string }>(`select id from "Portal" where "tenantId" = $1 and name = 'Admissions' and status = 'ACTIVE' order by "createdAt" limit 1`, [tenantId]);
    if (!found) throw new Error("The portal \"Admissions\" isn't there. Build the workspace first.");
    const portalId = found.id, { portal } = await as("admin", (user) => store.getPortal(user, portalId)), programIds = portal.settings.pack.programIds;
    const programmes = await sql<{ id: string; name: string }>(`select id, name from "Program" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, programIds]);
    const programme = (name: string) => programmes.find((entry) => entry.name === name)!.id;
    const stages = await sql<{ id: string; name: string; programId: string }>(`select id, name, "programId" from "ApplicationStage" where "tenantId" = $1 and "programId" = any($2::text[])`, [tenantId, programIds]);

    // ---- The workspace's own fields of applications; one stage asks for two of them
    const fields = [
        { key: "interview_score", label: "Interview score", type: "NUMBER" }, { key: "study_mode", label: "Study mode", type: "DROPDOWN", options: ["Full time", "Part time", "Online"] },
        { key: "hostel", label: "Needs a hostel room", type: "BOOLEAN" }, { key: "scholarship_note", label: "Scholarship note", type: "TEXT", entityType: "PROGRAM", entityTypeId: programme("MBA") },
    ];
    const fieldRows = () => sql<{ id: string; key: string }>(`select f.id, f.key from "FieldDefinition" f join "ObjectDefinition" o on o.id = f."objectId" where f."tenantId" = $1 and lower(o.name) = 'application' and f."deletedAt" is null`, [tenantId]);
    const there = await fieldRows();
    for (const [order, field] of fields.entries()) if (!there.some((row) => row.key === field.key)) await as("admin", (user) => createCustomFieldForTenant(user, { objectType: "APPLICATION", ...field, order }));
    const own = await fieldRows(), fieldId = (key: string) => own.find((row) => row.key === key)!.id;
    const review = stages.find((stage) => stage.programId === programme("MBA") && stage.name === "Under review")!;
    await as("admin", (user) => updateCatalogEntityForTenant(user, "application-stages", review.id, { requiredFieldIds: [fieldId("interview_score"), fieldId("study_mode")] }));

    // ---- Templates for messages: made-up ones, and an SMS provider at an address that doesn't exist
    await sql(`insert into "CommunicationProviderConfig" (id, "tenantId", channel, "providerType", name, config) values ($1, $2, 'SMS', 'GENERIC_HTTP', 'SMS for admissions', $3::jsonb) on conflict do nothing`, [randomUUID(), tenantId, JSON.stringify({ endpointUrl: "https://sms.example.com/send" })]);
    const sms: Array<[string, string]> = [
        ["Application news", "Hello {{firstName}}, news about your {{title}} application: {{detail}}. See {{link}} Demo Institute"],
        ["Fee to pay", "Hello {{firstName}}, please pay {{detail}} for {{title}}. Pay here: {{link}} Demo Institute"],
        ["Interview time", "Hello {{firstName}}, your interview is on {{detail}}. Join from your page: {{link}} Demo Institute"],
        ["Link to the portal", "Hello {{firstName}}, start or follow your application here: {{link}} Demo Institute"],
    ];
    for (const [name, body] of sms) await sql(`insert into "CommunicationTemplate" (id, "tenantId", channel, name, body, tokens) values ($1, $2, 'SMS', $3, $4, $5) on conflict do nothing`, [randomUUID(), tenantId, name, body, [...body.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1])]);
    const page = { type: "BUTTONS", buttons: [{ type: "URL", text: "Open my page", url: "https://apply.example.com/{{1}}" }] };
    const whatsapp: Array<[string, string]> = [
        ["application_news", "Hello {{1}}, there is news about your application for {{2}}: {{3}}."], ["interview_time", "Hello {{1}}, your interview for {{2}} is on {{3}}."], ["portal_link", "Hello {{1}}, you can start your application at {{2}} here. It takes about ten minutes."],
    ];
    for (const [at, [name, text]] of whatsapp.entries())
        await sql(`insert into "WhatsAppTemplate" (id, "tenantId", "connectionId", source, "externalId", name, language, category, status, components, variables, "legacyBlanks", "syncedAt")
                   select $1, $2, id, 'SYNCED', $3, $4, 'en', 'UTILITY', 'APPROVED', $5::jsonb, '{}'::jsonb, false, now() from "WhatsAppConnection" where "tenantId" = $2 order by "createdAt" limit 1 on conflict do nothing`,
            [randomUUID(), tenantId, `30000000000001${at}`, name, JSON.stringify([{ type: "BODY", text }, page])]);
    const known = await visiting(() => newsTemplates(tenantId));
    const smsChoice = (name: string) => { const template = known.sms.find((entry) => entry.name === name)!; return { templateId: template.id, blanks: Object.fromEntries(template.fields.map(({ key }): [string, NewsBlank] => [key, { from: key as NewsValue }])) }; };
    // The blanks in their order; the last one is the end of the button's address.
    const chatChoice = (name: string, values: NewsValue[]) => { const template = known.whatsapp.find((entry) => entry.name.startsWith(name))!; return { templateId: template.id, blanks: Object.fromEntries(template.fields.map(({ key }, at): [string, NewsBlank] => [key, { from: [...values, "linkEnd" as const][at]! }])) }; };
    const news = chatChoice("application_news", ["firstName", "title", "detail"]), time = chatChoice("interview_time", ["firstName", "title", "detail"]);
    const phone: PhoneNews = Object.fromEntries((Object.entries({
        STATUS: { whatsapp: news }, DOCUMENT: { sms: smsChoice("Application news"), whatsapp: news }, REOPENED: { sms: smsChoice("Application news") }, REMINDER: { whatsapp: news }, FEE_DUE: { sms: smsChoice("Fee to pay") },
        INTERVIEW_BOOKED: { sms: smsChoice("Interview time"), whatsapp: time }, INTERVIEW_REMINDER: { whatsapp: time }, LINK: { sms: smsChoice("Link to the portal"), whatsapp: chatChoice("portal_link", ["firstName", "portal"]) },
    }) as Array<[NewsKind, object]>));

    // ---- Settings: interviews, messages, and what people see of the CRM
    await as("admin", (user) => store.changePortal(user, portalId, {
        settings: {
            ...portal.settings, messages: { ...portal.settings.messages, phone },
            interviews: { ...portal.settings.interviews, on: true, stageIds: stages.filter((stage) => stage.name === "Under review").map((stage) => stage.id), gapMinutes: 10, text: "Please have your ID proof and your latest mark sheet with you, and join from a quiet place." },
            shownFields: [{ field: "application.custom.study_mode", label: "How you want to study" }, { field: "application.custom.hostel", label: "Room in the hostel" }, { field: "lead.custom.preferred_intake" }],
        },
    }));

    // ---- The draft: everything on one page (new portals have it), and documents that wait for the first fee
    const [fee] = await sql<{ id: string }>(`select id from "PortalFee" where "tenantId" = $1 and "portalId" = $2 and name = 'Application fee' limit 1`, [tenantId, portalId]);
    await as("admin", async (user) => {
        const now = await store.getPortal(user, portalId), document = structuredClone(now.portal.draft) as PortalDocument, starter = starterDocument({ packKey: "education", name: "Admissions", look: "campus" });
        const steps = document.forms.find((form) => form.purpose === "SUBMISSION")!.steps, documents = steps.find((step) => step.title === "Documents")!, text = JSON.stringify(document.pages);
        if (documents.opens && text.includes('"type":"journey"') && text.includes('"type":"interview"')) return;
        documents.opens = { feeIds: [fee!.id] };
        if (!text.includes('"type":"journey"')) document.pages.splice(document.pages.findIndex((entry) => entry.path === "application"), 0, starter.pages.find((entry) => entry.path === "my-application")!);
        const status = document.pages.find((entry) => entry.path === "status")!.sections[0]!.children!;
        if (!text.includes('"type":"interview"')) status.splice(1, 0, { id: newId(), type: "interview", props: { title: "Interview" } } as never);
        await store.saveDraft(user, portalId, { document, baseRevision: now.portal.draftRevision });
    });

    // ---- Who holds interviews, and when
    const today = dayOf(Date.now(), ZONE), ahead = (weekday: number, weeks = 0) => { let day = nextDay(today, 2); while (weekdayOf(day) !== weekday) day = nextDay(day); return nextDay(day, weeks * 7); };
    const hours: Array<[Staff, Array<{ days: number[]; from: number; to: number }>]> = [
        ["senior", [{ days: [1, 3, 5], from: 10, to: 13 }, { days: [2], from: 15, to: 17 }]], ["head", [{ days: [2, 4], from: 11, to: 16 }]], ["arjun", [{ days: [6], from: 10, to: 13 }]],
    ];
    if (!(await sql(`select 1 from "PortalInterviewer" where "portalId" = $1`, [portalId])).length) await as("admin", async (user) => {
        for (const [who, times] of hours) {
            const userId = person(who).id;
            await saveInterviewer(user, portalId, { userId, meetingUrl: `https://meet.example.com/${STAFF[who].email.split("@")[0]!.replace(".", "-")}` });
            for (const { days, from, to } of times) await addTimes(user, portalId, { kind: "WEEKLY", userId, weekdays: days, startMinute: from * HOUR, endMinute: to * HOUR });
        }
        await addTimes(user, portalId, { kind: "OFF", userId: person("senior").id, fromDate: ahead(3, 1), startMinute: 0, endMinute: 1440 });
        await addTimes(user, portalId, { kind: "ONCE", userId: person("arjun").id, fromDate: ahead(4), startMinute: 17 * HOUR, endMinute: 19 * HOUR });
    });

    // ---- More people: interviews in every state, one who waits for a payment, some who stopped on the way
    const site = (await visiting(() => siteForPortal(tenantId, portalId, false)))!;
    const count = (await sql<{ n: number }>(`select count(*)::int as n from "PortalSubmission" where "portalId" = $1`, [portalId]))[0]!.n;
    const main = (await sql<{ id: string }>(`select id from "PortalSubmission" where "portalId" = $1 and number = 1006`, [portalId]))[0]!.id;
    if (count <= 6) {
        const leads = await sql<{ id: string; name: string; email: string; phone: string }>(
            `select l.id, l.name, l.email, l.phone from "Lead" l where l."tenantId" = $1 and l."deletedAt" is null and l.email is not null and l."ownerId" = any($2::text[])
                and not exists (select 1 from "PortalAccount" a where a."leadId" = l.id) and not exists (select 1 from "Application" a where a."leadId" = l.id) order by l."createdAt" desc, l.id limit 13 offset 24`,
            [tenantId, (["priya", "senior", "arjun"] as const).map((who) => person(who).id)]);
        if (leads.length < 13) throw new Error("Too few leads for the portal.");
        const signUp = async (at: number, daysAgo: number): Promise<AccountRow> => {
            const id = randomUUID(), lead = leads[at]!;
            await sql(`insert into "PortalAccount" (id, "tenantId", "portalId", "isTest", kind, name, email, "emailVerifiedAt", phone, "leadId", "lastSeenAt", "createdAt") values ($1, $2, $3, false, 'PERSON', $4, $5, now(), $6, $7, now(), now() - make_interval(days => $8))`,
                [id, tenantId, portalId, lead.name, lead.email.toLowerCase(), lead.phone, lead.id, daysAgo]);
            return (await accountById(tenantId, id))!;
        };
        /** Starts a form; `until` says how far they came, `paid` whether the application fee is in. */
        const apply = async (at: number, daysAgo: number, program: string, until: "START" | "ABOUT" | "ALL", paid: boolean): Promise<string> => {
            const account = await signUp(at, daysAgo), { id } = await visiting(() => startSubmission(site, account, { programId: programme(program), requestKey: randomUUID() }));
            if (until !== "START") await visiting(async () => {
                const row = (await submissionById(tenantId, id))!, about = { birthday: "2004-02-01", address: { line1: "1 Demo Street", city: "Bengaluru", state: "Karnataka", postcode: "560001", country: "IN" } };
                const answers = { ...row.answers, ...about, ...(until === "ALL" ? { education: [{ level: "12", school: "Demo School", year: 2022, marks: "79%" }], working: false } : {}) } as Answers;
                await saveAnswers(site, account, id, { answers, revision: row.revision });
            });
            if (until === "ALL") {
                if (paid) {
                    const charge = (await visiting(() => chargesForSubmission(null, tenantId, id))).find((entry) => entry.name === "Application fee")!;
                    await as("head", (user) => desk.recordOffline(user, charge.id, { amountMinor: 100_000, method: "BANK_TRANSFER", offlineReference: `DEMO-${4500 + at}`, note: null, requestKey: randomUUID() }));
                }
                await visiting(async () => { await sendIn(site, account, id, { revision: (await submissionById(tenantId, id))!.revision, declaration: true, whenPaid: !paid }, "127.0.0.1"); });
            }
            await sql(`update "PortalSubmission" set "createdAt" = now() - make_interval(days => $3), "submittedAt" = case when "submittedAt" is null then null else now() - make_interval(days => $4, hours => 3) end, "updatedAt" = now() - make_interval(days => $4) where "tenantId" = $1 and id = $2`, [tenantId, id, daysAgo, Math.max(0, daysAgo - 2)]);
            return id;
        };
        /** At a stage where an interview can be booked. */
        const reviewed = async (id: string, program: string) => {
            const stage = stages.find((entry) => entry.programId === programme(program) && entry.name === "Under review")!;
            await sql(`update "Application" set "stageId" = $3 where "tenantId" = $1 and id = (select "applicationId" from "PortalSubmission" where "tenantId" = $1 and id = $2)`, [tenantId, id, stage.id]);
            await sql(`update "PortalSubmission" set "stageId" = $3 where "tenantId" = $1 and id = $2`, [tenantId, id, stage.id]);
        };
        const book = (id: string, who: Staff, day: string, minute: number, by: "PERSON" | "STAFF") => visiting(() => withTransaction({ id: "", tenantId }, async (tx) => {
            const submission = (await submissionById(tenantId, id, tx, true))!, startsAt = new Date(atMinute(day, minute, ZONE));
            const row = await writeTime(tx, submission, null, { interviewerId: person(who).id, startsAt, endsAt: new Date(+startsAt + 30 * 60_000), meetingUrl: await usualLink(tenantId, portalId, person(who).id, tx) }, by, { stageDue: false });
            await addEvent(tx, submission, "INTERVIEW_BOOKED", by === "PERSON" ? { kind: "PERSON", id: submission.accountId, name: null } : { kind: "STAFF", id: person(who).id, name: STAFF[who].name }, true, { note: whenText(startsAt, ZONE), interviewId: row.id });
        }));
        const end = (id: string, status: "DONE" | "MISSED" | "CANCELLED", note: string, mayRebook = false) => visiting(() => withTransaction({ id: "", tenantId }, async (tx) => endInterview(tx, (await latestInterview(tenantId, id, tx, true))!, status, "STAFF", { note, mayRebook })));

        const booked: Array<[number, number, string, Staff, string, number, "PERSON" | "STAFF"]> = [
            [0, 8, "BBA", "senior", ahead(1), 10 * HOUR + 40, "PERSON"], [1, 9, "MCA", "head", ahead(2), 11 * HOUR, "PERSON"], [2, 7, "B.Tech CSE", "head", ahead(4), 11 * HOUR + 40, "STAFF"],
            [3, 11, "BBA", "senior", nextDay(today, -1), 11 * HOUR + 20, "PERSON"], [4, 14, "MBA", "head", nextDay(today, -5), 12 * HOUR, "PERSON"], [5, 13, "MCA", "senior", nextDay(today, -3), 10 * HOUR, "PERSON"], [6, 12, "BBA", "arjun", nextDay(today, -2), 17 * HOUR, "STAFF"],
        ];
        const made: string[] = [];
        for (const [at, daysAgo, program, who, day, minute, by] of booked) {
            const id = await apply(at, daysAgo, program, "ALL", true);
            await reviewed(id, program);
            await book(id, who, day, minute, by);
            made.push(id);
        }
        await end(made[4]!, "DONE", "Speaks well about her project. Good fit for the first batch.");
        await end(made[5]!, "MISSED", "Not reachable by phone either.", true);
        await end(made[6]!, "CANCELLED", "The interviewer is ill. Please choose another time.");
        await book(main, "senior", ahead(5), 10 * HOUR + 40, "PERSON");
        await apply(7, 2, "MCA", "ALL", false); // waits for the payment
        await apply(8, 6, "BBA", "ABOUT", false);
        await apply(9, 4, "MBA", "ABOUT", false);
        await apply(10, 5, "B.Tech CSE", "START", false);
        for (const at of [11, 12]) await signUp(at, at - 8);
    }

    // ---- What the workspace's own fields say: study mode and hostel once an application went on, a score after its review
    const applications = await sql<{ id: string; stage: string }>(`select a.id, s.name as stage from "Application" a join "ApplicationStage" s on s.id = a."stageId" where a."tenantId" = $1 and s.name not in ('Application started', 'Withdrawn')
        and not exists (select 1 from "PortalSubmission" p where p."applicationId" = a.id and p."portalId" <> $2) order by a."applicationNumber"`, [tenantId, portalId]);
    const [mainApplication] = await sql<{ id: string }>(`select "applicationId" as id from "PortalSubmission" where id = $1`, [main]);
    for (const [at, { id, stage }] of [...applications, { id: mainApplication!.id, stage: "Application started" }].entries()) {
        const customFields = { study_mode: ["Full time", "Part time", "Full time", "Online"][at % 4], hostel: at % 2 === 0, ...(["Offer issued", "Fee paid"].includes(stage) ? { interview_score: 62 + ((at * 7) % 34) } : {}) };
        await as("admin", (user) => saveApplicationFields(user, id, { customFields }));
    }
    // The list of applications says when each was made.
    await sql(`update "Application" a set "createdAt" = p."createdAt" from "PortalSubmission" p where p."applicationId" = a.id and p."portalId" = $1`, [portalId]);

    // ---- Results: how far everybody came, and the history of the last weeks on the days it belongs to
    const [version] = await sql<{ steps: Array<{ id: string; title: string }> }>(`select form -> 'steps' as steps from "PortalSubmission" where "tenantId" = $1 and id = $2`, [tenantId, main]);
    const step = (title: string) => version!.steps.find((entry) => entry.title === title)!.id;
    for (const [number, title] of [[1003, "Education"], [1015, "About you"], [1016, "Education"], [1017, "Programme"]] as const) await sql(`update "PortalSubmission" set "lastStep" = $3 where "portalId" = $1 and number = $2`, [portalId, number, step(title)]);
    await sql(`update "PortalSubmission" set "lastStep" = $2 where "portalId" = $1 and number not in (1001, 1002, 1003, 1015, 1016, 1017)`, [portalId, version!.steps.at(-1)!.id]);
    const EVENTS: Array<[string, string]> = [["STARTED", '"createdAt"'], ["FILE_UPLOADED", 's."createdAt" + interval \'1 hour\''], ["SUBMITTED", '"submittedAt"'], ["INTERVIEW_BOOKED", 's."submittedAt" + interval \'1 day\'']];
    for (const [kind, at] of EVENTS) await sql(`update "PortalSubmissionEvent" e set "createdAt" = least(now(), ${at.startsWith("s.") ? at : `s.${at}`}) from "PortalSubmission" s where s.id = e."submissionId" and s."portalId" = $1 and s."submittedAt" is not null and e.kind = $2`, [portalId, kind]);
    await sql(`update "PortalCharge" c set "paidAt" = s."submittedAt" - interval '1 hour' from "PortalSubmission" s where s.id = c."submissionId" and s."portalId" = $1 and s."submittedAt" is not null and c."paidAt" is not null`, [portalId]);

    // ---- Visits of the last four weeks, and links that were sent from a lead
    for (let back = 27; back >= 0; back--) {
        const day = nextDay(today, -back), visits = 14 + ((back * 7) % 11) + (weekdayOf(day) >= 6 ? -8 : 6);
        await sql(`insert into "PortalDailyCount" ("tenantId", "portalId", day, kind, key, count) values ($1, $2, $3::date, 'VISIT', 'demo', $4) on conflict do nothing`, [tenantId, portalId, day, visits]);
    }
    const [lead] = await sql<{ id: string }>(`select id from "Lead" where "tenantId" = $1 and name = 'Demo Student 2' and "deletedAt" is null limit 1`, [tenantId]);
    if (lead && !(await sql(`select 1 from "PortalInvitation" where "leadId" = $1`, [lead.id])).length)
        await sql(`insert into "PortalInvitation" (id, "tenantId", "portalId", "leadId", "tokenHash", channels, "createdBy", "createdByName", "createdAt", "expiresAt", "openedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, now() - interval '6 hours', now() + interval '29 days', now() - interval '4 hours')`,
            [randomUUID(), tenantId, portalId, lead.id, randomBytes(32).toString("hex"), ["EMAIL"], person("priya").id, STAFF.priya.name]);
}
