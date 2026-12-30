import { randomBytes, randomUUID } from "crypto";
import { runWithTenantContext } from "../../src/lib/db/tenant-context";
import { newId } from "../../src/lib/portals/blocks";
import type { PortalDocument } from "../../src/lib/portals/document";
import { allFields, type Answers } from "../../src/lib/portals/forms";
import { gstinCheck } from "../../src/lib/portals/payments";
import { translatableTexts } from "../../src/lib/portals/problems";
import { stageNameKey } from "../../src/lib/portals/settings";
import { getCurrentUserById } from "../../src/lib/repositories/auth-admin-postgres";
import { addDomain } from "../../src/lib/server/portals/domains";
import { uploadFile } from "../../src/lib/server/portals/files";
import { forgetPortalHosts } from "../../src/lib/server/portals/hosts";
import { askQuestion } from "../../src/lib/server/portals/messages";
import { chargesForSubmission } from "../../src/lib/server/portals/payments";
import * as catalog from "../../src/lib/server/portals/payments/catalog";
import * as connections from "../../src/lib/server/portals/payments/connections";
import * as desk from "../../src/lib/server/portals/payments/desk";
import { askRefund } from "../../src/lib/server/portals/payments/refunds";
import { siteForPortal, type AccountRow, type SiteContext } from "../../src/lib/server/portals/site";
import * as staff from "../../src/lib/server/portals/staff";
import * as store from "../../src/lib/server/portals/store";
import { submissionById } from "../../src/lib/server/portals/submission-row";
import { saveAnswers, sendIn, startSubmission, withdraw } from "../../src/lib/server/portals/submissions";
import { accountById } from "../../src/lib/server/portals/sync";
import { addComment, addTester, saveTemplate } from "../../src/lib/server/portals/team";
import { sql } from "../demo/db";
import type { DemoPeople, DemoPersonKey } from "../demo/people";
import { HELP_WORKSPACE } from "./demo-names";
import { addPortalsMore } from "./demo-portals-more";

// Portals for the help pictures: one that is live with people in every state, a newer version on staging, fees, a refund
// that waits, and a second portal that is still a draft. No message, no gateway and no scanner is ever reached.
const tenantId = HELP_WORKSPACE.id;
type Who = Exclude<DemoPersonKey, "partner">;
const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const HINDI: Record<string, string> = {
    Home: "मुख्य पृष्ठ", "Apply online, step by step": "ऑनलाइन आवेदन करें, चरण दर चरण", "How it works": "यह कैसे काम करता है", Programmes: "पाठ्यक्रम", "Ask us": "हमसे पूछें", Contact: "संपर्क", "Sign in": "साइन इन करें", "First name": "पहला नाम", "Last name": "उपनाम", "Date of birth": "जन्म तिथि",
};

const STAGE_WORDS: Record<string, { label: string; text: string }> = {
    "Application started": { label: "We have your application", text: "We look at it within three working days." },
    "Documents submitted": { label: "We are checking your papers", text: "You get a message when we need something else." },
    "Under review": { label: "The university is looking at it", text: "This can take up to two weeks." },
};

export async function addPortals(people: DemoPeople) {
    // Files are "checked" by the harmless test scanner, which exists on a developer's computer only.
    process.env.FILE_SCANNER = "test";
    const as = <T>(who: Who, work: (user: any) => Promise<T>) => runWithTenantContext({ tenantId, userId: people[who].userId, roleId: people[who].actor.roleId ?? null }, async () => work(await getCurrentUserById(people[who].userId)));
    const visiting = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId, userId: null, roleId: null }, work);

    // ---- Who may do what: a role that says nothing has no portals
    for (const [role, level] of [["head", "full"], ["senior", "write"], ["counsellor", "read"]] as const)
        await sql(`update "Role" set permissions = jsonb_set(permissions, '{modules,portals}', to_jsonb($3::text)) where "tenantId" = $1 and id = $2`, [tenantId, people.roleIds[role], level]);

    // ---- The portal: pages, form, languages, versions
    const programmes = await sql<{ id: string; name: string }>(
        `select distinct on (p.name) p.id, p.name from "Program" p join "University" u on u.id = p."universityId" where p."tenantId" = $1 and p."isActive" and p.name in ('BBA', 'MBA', 'MCA', 'B.Tech CSE') order by p.name, u.name`, [tenantId]);
    const programme = (name: string) => programmes.find((entry) => entry.name === name)!.id;
    const { id: portalId } = await as("admin", (user) => store.createPortal(user, { name: "Admissions", packKey: "education", look: "campus" }));
    const { portal } = await as("admin", (user) => store.getPortal(user, portalId));
    const settings = portal.settings;
    // Kept for each stage and once under its name, as the screen saves them.
    const stages = await sql<{ id: string; name: string }>(`select id, name from "ApplicationStage" where "tenantId" = $1 and "programId" = any($2::text[])`, [tenantId, programmes.map((entry) => entry.id)]);
    const stageWords = Object.fromEntries(stages.flatMap(({ id, name }) => { const words = STAGE_WORDS[name]; return words ? [[id, words], [stageNameKey(name), words]] : []; }));
    await as("admin", (user) => store.changePortal(user, portalId, {
        settings: {
            ...settings, pack: { ...settings.pack, programIds: programmes.map((entry) => entry.id) }, partners: { mode: "FILL_CONFIRM" }, questions: { ...settings.questions, mode: "CHAT" },
            privacy: { ...settings.privacy, marketingText: "Send me news about new programmes and open days.", guardianAge: 18 },
            stageWords,
        },
    }));
    const change = async (who: Who, edit: (document: PortalDocument) => void) => as(who, async (user) => {
        const now = await store.getPortal(user, portalId), document = structuredClone(now.portal.draft) as PortalDocument;
        edit(document);
        await store.saveDraft(user, portalId, { document, baseRevision: now.portal.draftRevision });
    });
    const publish = (who: Who, to: "STAGING" | "LIVE", note: string, versionId?: string, withApp?: string) =>
        as(who, (user) => store.publishPortal({ ...user, ...(withApp ? { changeSource: { kind: "AI_APP", id: "demo", label: withApp } } : {}) }, portalId, { to, note, ...(versionId ? { versionId } : {}) })).then((answer) => answer.version.id);

    await change("admin", (document) => {
        const privacy = document.pages.find((page) => page.path === "privacy")!;
        privacy.sections = [{
            id: newId(), type: "section", props: { width: "narrow" }, children: [{
                id: newId(), type: "text",
                props: { html: "<h1>Privacy notice</h1><p>Demo Institute asks for these details to handle your application. We keep them for two years. Write to demo.manager@example.com to see or delete them.</p>" },
            }],
        }] as never;
    });
    const first = await publish("admin", "STAGING", "First version");
    await publish("admin", "LIVE", "First version", first);
    await change("senior", (document) => {
        const education = document.forms.find((form) => form.purpose === "SUBMISSION")!.steps.find((step) => step.title === "Education")!;
        education.fields.push(
            { id: newId(), key: "working", type: "yesno", label: "Are you working now?", required: false, width: "full" } as never,
            { id: newId(), key: "employer", type: "text", label: "Name of your employer", required: true, width: "full", showIf: { match: "all", rules: [{ field: "working", is: "equals", value: true }] } } as never);
    });
    const second = await publish("senior", "STAGING", "Asks about work experience");
    await publish("admin", "LIVE", "Asks about work experience", second);
    const words = translatableTexts((await as("admin", (user) => store.getPortal(user, portalId))).portal.draft).filter((entry) => HINDI[entry.text]);
    await change("senior", (document) => {
        document.languages.others = ["hi"];
        document.translations = { ...document.translations, hi: Object.fromEntries(words.map((entry) => [entry.key, HINDI[entry.text]!])) };
    });
    await publish("senior", "STAGING", "First texts in Hindi", undefined, "Claude");

    // ---- Web addresses: two that work, one that waits for its DNS records
    for (const [hostname, environment] of [["apply.example.com", "LIVE"], ["apply-test.example.com", "STAGING"]])
        await sql(`insert into "PortalDomain" (id, "tenantId", "portalId", environment, hostname, token, status, "isMain", "checkedAt", "connectedAt") values ($1, $2, $3, $4, $5, $6, 'CONNECTED', true, now(), now())`, [randomUUID(), tenantId, portalId, environment, hostname, randomBytes(24).toString("hex")]);
    await as("admin", (user) => addDomain(user, portalId, { environment: "LIVE", hostname: "admissions.example.com" }));
    forgetPortalHosts();
    await as("senior", async (user) => {
        await addTester(user, portalId, { name: "Demo Counsellor 1", email: "demo.counsellor1@example.com" });
        await addTester(user, portalId, { name: "Demo Counsellor 3", email: "demo.counsellor3@example.com" });
        const home = (await store.getPortal(user, portalId)).portal.draft.pages[0]!;
        await addComment(user, portalId, { pageId: home.id, nodeId: home.sections[0]!.id, body: "Can we add a photo of the campus here?" });
        await saveTemplate(user, { kind: "PORTAL", name: "Our admissions portal", packKey: "education", content: (await store.getPortal(user, portalId)).portal.draft });
    });

    // ---- Money: a rule, receipts, fees, discounts and a gateway for practice, whose keys are made up here and lead nowhere
    const gstin = "29AAAAA0000A1Z";
    await as("admin", (user) => catalog.savePaymentSettings(user, {
        refundRule: "SECOND", refundLimitMinor: 0, legalName: "Demo Institute", gstin: gstin + gstinCheck(gstin), stateCode: "29", address: { line1: "1 Demo Street", line2: null, city: "Bengaluru", pincode: "560001" },
        receiptPrefix: "RCT", invoicePrefix: "INV", creditPrefix: "CRN", refundPrefix: "RFN", receiptNote: "Questions about this receipt: demo.manager@example.com",
    }));
    const base = { portalId, currency: "INR", description: null };
    await as("head", async (user) => {
        await catalog.createFee(user, { ...base, kind: "APPLICATION", name: "Application fee", amountMinor: 100_000, dueWhen: "BEFORE_SUBMIT", neededToSubmit: true });
        await catalog.createFee(user, { ...base, kind: "REGISTRATION", name: "Registration fee", amountMinor: 250_000, dueWhen: "AFTER_SUBMIT", dueDays: 7, gstOn: true, gstRateBp: 1800, sac: "999293", priceIncludesTax: true, position: 1 });
        await catalog.createFee(user, {
            ...base, kind: "INSTALMENT", name: "First-year fee", amountMinor: 9_000_000, dueWhen: "AFTER_SUBMIT", dueDays: 0, subjects: { programId: [programme("BBA")] }, position: 2,
            instalments: [{ name: "At admission", amountMinor: 3_000_000, dueDays: 15 }, { name: "Second term", amountMinor: 3_000_000, dueDays: 120 }, { name: "Third term", amountMinor: 3_000_000, dueDays: 240 }],
        });
        await catalog.createDiscount(user, { portalId, kind: "VOUCHER", name: "Early applicants", code: "EARLY10", percentBp: 1000, amountMinor: null, maxUses: 200, maxUsesPerPerson: 1 });
        await catalog.createDiscount(user, { portalId, kind: "SCHOLARSHIP", name: "Merit scholarship", percentBp: 2000, amountMinor: null, maxAmountMinor: 2_000_000 });
    });
    connections.useGatewayTransport(async () => ({ status: 200, ok: true, text: JSON.stringify({ items: [], count: 0 }) }));
    try {
        const made = () => randomUUID().replaceAll("-", "");
        await as("admin", (user) => connections.createConnection(user, { provider: "RAZORPAY", portalId: null, name: "Practice account", mode: "TEST", keys: { keyId: ["rzp", "test", made().slice(0, 14)].join("_"), keySecret: made(), webhookSecret: made() } }));
        await sql(`update "PortalPaymentConnection" set "lastMessageAt" = now() - interval '2 hours' where "tenantId" = $1`, [tenantId]);
    } finally { connections.useGatewayTransport(null); }

    // ---- People who are leads already, each in another state
    const site = (await visiting(() => siteForPortal(tenantId, portalId, false)))!;
    const leads = await sql<{ id: string; name: string; email: string; phone: string }>(
        `select id, name, email, phone from "Lead" where "tenantId" = $1 and "deletedAt" is null and email is not null and "ownerId" = any($2::text[]) order by "createdAt" desc, id limit 7 offset 24`, [tenantId, [people.priya.userId, people.senior.userId]]);
    const lead = (at: number) => { const found = leads[at]; if (!found) throw new Error("Too few leads for the portal."); return found; };
    const begin = (at: number, programName: string) => visiting(() => begun(site, lead(at), programme(programName)));
    const chargeOf = async (submissionId: string, name: string) => (await visiting(() => chargesForSubmission(null, tenantId, submissionId))).find((charge) => charge.name === name)!.id;
    const pay = async (submissionId: string, name: string, amountMinor: number, method: "CASH" | "CHEQUE" | "BANK_TRANSFER", offlineReference: string | null = null) =>
        (await as("head", async (user) => desk.recordOffline(user, await chargeOf(submissionId, name), { amountMinor, method, offlineReference, note: null, requestKey: randomUUID() }))).paymentId;
    const send = (one: Begun) => visiting(async () => { await sendIn(site, one.account, one.id, { revision: (await submissionById(tenantId, one.id))!.revision, declaration: true }, "127.0.0.1"); });
    const fill = (one: Begun, more: Answers = {}) => visiting(async () => {
        const row = (await submissionById(tenantId, one.id))!;
        const answers: Answers = { ...row.answers, birthday: "2004-02-01", address: { line1: "1 Demo Street", city: "Bengaluru", state: "Karnataka", postcode: "560001", country: "IN" }, education: [{ level: "12", school: "Demo School", year: 2022, marks: "82%" }], working: false, ...more } as Answers;
        const saved = await saveAnswers(site, one.account, one.id, { answers, revision: row.revision });
        if (Object.keys(saved.errors).length) throw new Error(`Portal answers: ${JSON.stringify(saved.errors)}`);
    });
    // Papers by the first words of their name.
    const papers = async (one: Begun, names: string[]) => {
        for (const name of names) {
            const [paper] = await sql<{ id: string }>(`select id from "ApplicationChecklist" where "tenantId" = $1 and "programId" = $2 and name like $3 limit 1`, [tenantId, one.programId, `${name}%`]);
            if (!paper) throw new Error(`The programme doesn't ask for "${name}".`);
            await visiting(() => uploadFile(site, one.account, one.id, { fieldKey: `doc:${paper.id}`, requestKey: randomUUID(), fileName: `${name.toLowerCase().replaceAll(" ", "-")}.pdf`, bytes: PDF }));
        }
    };
    const file = (one: Begun, name: string) => sql<{ id: string }>(`select id from "PortalFile" where "tenantId" = $1 and "submissionId" = $2 and "fileName" like $3 limit 1`, [tenantId, one.id, `${name}%`]).then((rows) => rows[0]!.id);

    // Withdrawn, then one that somebody is still filling in, and one whose fee is late.
    const gone = await begin(0, "MCA");
    await visiting(() => withdraw(site, gone.account, gone.id));
    await begin(1, "MBA");
    const late = await begin(2, "B.Tech CSE");
    await fill(late);
    await as("head", async (user) => desk.moveDueDay(user, await chargeOf(late.id, "Application fee"), { dueOn: new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10) }));

    // Sent in, paid twice by mistake: a refund that waits for a second person.
    const refund = await begin(3, "MCA");
    await fill(refund);
    const paid = await pay(refund.id, "Application fee", 100_000, "BANK_TRANSFER", "DEMO-4471");
    await send(refund);
    await as("head", (user) => askRefund(user, paid, { amountMinor: 100_000, reason: "The student paid this fee at our office as well.", method: "OFFLINE", offlineReference: null, requestKey: randomUUID() }));

    // Sent in and opened again for one section; one paper was sent back.
    const again = await begin(4, "MBA");
    await fill(again);
    await papers(again, ["Class 12 marksheet", "Graduation marksheet"]);
    await pay(again.id, "Application fee", 100_000, "CASH");
    await send(again);
    await as("admin", async (user) => {
        await staff.reviewFile(user, again.id, await file(again, "class-12"), { accept: true });
        await staff.reviewFile(user, again.id, await file(again, "graduation"), { accept: false, reason: "The second page is missing. Please upload both pages." });
        const steps = (await submissionById(tenantId, again.id))!.form.steps;
        await staff.reopenSubmission(user, again.id, { sections: [steps.find((step) => step.title === "Education")!.id], note: "Please add your graduation, with the year and the marks." });
    });

    // The one the pictures open: sent in, paid, with files to look at and a question.
    const main = await begin(5, "BBA");
    await fill(main);
    await visiting(() => uploadFile(site, main.account, main.id, { fieldKey: "photo", requestKey: randomUUID(), fileName: "photo.png", bytes: PNG }));
    await papers(main, ["Class 12 marksheet", "ID proof"]);
    await pay(main.id, "Application fee", 100_000, "CHEQUE", "004512");
    await send(main);
    await pay(main.id, "Registration fee", 250_000, "BANK_TRANSFER", "DEMO-4498");
    await visiting(() => askQuestion(site, main.account, { body: "Is there a hostel for first-year students, and when can I visit it?", submissionId: main.id, requestKey: randomUUID() }));

    // Everything above happened just now; a list with one time in every row looks made up.
    const ages: Array<[string, number]> = [[gone.id, 12], [late.id, 6], [refund.id, 5], [again.id, 3], [main.id, 1]];
    for (const [id, days] of ages)
        await sql(`update "PortalSubmission" set "createdAt" = "createdAt" - make_interval(days => $3 + 1, hours => $3), "submittedAt" = "submittedAt" - make_interval(days => $3, hours => $3), "updatedAt" = "updatedAt" - make_interval(days => $3) where "tenantId" = $1 and id = $2`, [tenantId, id, days]);

    // ---- A second portal, for requests, that nobody has published yet
    await as("admin", (user) => store.createPortal(user, { name: "Student services", packKey: "request", look: "bright" }));

    // ---- Interviews, messages by SMS and WhatsApp, fields people see, results
    await addPortalsMore();
}

type Begun = { id: string; programId: string; account: AccountRow };
/** Somebody we know signs up with a proven email, chooses a programme and starts. */
async function begun(site: SiteContext, lead: { id: string; name: string; email: string; phone: string }, programId: string): Promise<Begun> {
    const accountId = randomUUID();
    await sql(`insert into "PortalAccount" (id, "tenantId", "portalId", "isTest", kind, name, email, "emailVerifiedAt", phone, "leadId", "lastSeenAt") values ($1, $2, $3, false, 'PERSON', $4, $5, now(), $6, $7, now())`,
        [accountId, tenantId, site.portalId, lead.name, lead.email.toLowerCase(), lead.phone, lead.id]);
    const account = (await accountById(tenantId, accountId))!;
    const { id } = await startSubmission(site, account, { programId, requestKey: randomUUID() });
    const row = (await submissionById(tenantId, id))!, asked = allFields(row.form).find((field) => field.type === "programme");
    if (!asked || row.syncStatus !== "DONE") throw new Error(`The application of ${lead.name} wasn't made (${row.syncStatus}).`);
    return { id, programId, account };
}
