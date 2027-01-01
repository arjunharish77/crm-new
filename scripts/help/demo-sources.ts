import { getCurrentUserById } from "../../src/lib/repositories/auth-admin-postgres";
import { runWithTenantContext } from "../../src/lib/db/tenant-context";
import * as agencyPage from "../../src/lib/server/capture/agency-page";
import { agencyAnswer } from "../../src/lib/server/capture/agency-system";
import { setGoogleHttpForTests } from "../../src/lib/server/capture/google-ads";
import { keep, processDue, processNow } from "../../src/lib/server/capture/intake";
import { connect } from "../../src/lib/server/capture/meta-setup";
import { createSource, newSourceKey, readSource } from "../../src/lib/server/capture/sources";
import { addSpend } from "../../src/lib/server/capture/spend";
import { closeUploads } from "../../src/lib/server/capture/sweep";
import { addRows, startUpload } from "../../src/lib/server/capture/uploads";
import { setMetaHttpForTests } from "../../src/lib/server/whatsapp/meta-client";
import { sql } from "../demo/db";
import type { DemoPeople } from "../demo/people";
import { demoPhone, HELP_WORKSPACE } from "./demo-names";

// Lead sources for the help pictures: two agencies, a Meta form and a Google form with their leads, files and costs.
// Meta and Google are stand-ins that answer from here: nothing leaves this computer, and the keys are only words.
const tenantId = HELP_WORKSPACE.id;
const word = (text: string) => text.replace(/ /g, "-");
export const DEMO_PAGE = { id: "1001", name: "Demo Institute page" };
export const DEMO_FORMS = [{ id: "2001", name: "MBA enquiry form", isActive: true, questions: ["full_name", "phone_number", "email", "city", "which_course"] }, { id: "2002", name: "Campus visit form", isActive: true, questions: ["full_name", "phone_number", "city"] }];
const DAY = 86_400_000, dayAgo = (days: number) => new Date(Date.now() - days * DAY).toISOString().slice(0, 10);
const CITIES = ["Pune", "Nagpur", "Indore", "Jaipur", "Kochi", "Mysuru"];

function standIns() {
    const reply = (status: number, body: unknown) => ({ status, ok: status < 400, text: JSON.stringify(body) }) as never;
    setMetaHttpForTests(async (url, init) => {
        const path = new URL(url).pathname.replace(/^\/v[\d.]+\//, "");
        if (path.endsWith("/subscriptions")) return reply(200, init.method === "GET" ? { data: [] } : { success: true });
        if (path === "me/permissions") return reply(200, { data: ["leads_retrieval", "pages_show_list", "pages_read_engagement", "pages_manage_metadata", "ads_read"].map((permission) => ({ permission, status: "granted" })) });
        if (path === "me/accounts") return reply(200, { data: [DEMO_PAGE] });
        if (path === "me/adaccounts") return reply(200, { data: [{ account_id: "555001", name: "Demo Institute ads", currency: "INR" }] });
        if (path === DEMO_PAGE.id) return reply(200, { id: DEMO_PAGE.id, access_token: word("demo page token") });
        return reply(200, { success: true, data: [] });
    });
    setGoogleHttpForTests(async (url) => (url.endsWith("/token") ? reply(200, { access_token: word("demo access") })
        : reply(200, [{ results: [{ customerClient: { id: "9998887776", descriptiveName: "Demo Institute search ads", currencyCode: "INR" } }] }])));
}

export async function addSources(people: DemoPeople) {
    standIns();
    try {
        await runWithTenantContext({ tenantId, userId: people.admin.userId, roleId: people.admin.actor.roleId ?? null }, async () => build((await getCurrentUserById(people.admin.userId)) as never));
    } finally { setMetaHttpForTests(null); setGoogleHttpForTests(null); }
}

async function build(admin: { id: string; tenantId: string }) {
    const types = await sql<{ id: string; name: string }>(`select id, name from "OpportunityType" where "tenantId" = $1`, [tenantId]);
    const type = (part: string) => types.find((item) => item.name.endsWith(part))!.id;
    const mba = type("– MBA"), btech = type("B.Tech CSE");
    const make = async (input: Record<string, unknown>) => (await readSource(tenantId, await createSource(admin, { isActive: true, connectionId: null, settings: {}, ...input } as never)))!;
    const accounts = { appId: "300300300", keys: { accessToken: word("demo access token"), appSecret: word("demo app secret") } };
    const meta = await connect(admin, null, { kind: "META", name: "Demo Institute on Meta", ...accounts });
    const google = await connect(admin, null, { kind: "GOOGLE_ADS", name: "Demo Institute Google Ads", clientId: "demo-client", managerId: "123-456-7890", keys: { developerToken: word("demo developer token"), clientSecret: word("demo client secret"), refreshToken: word("demo refresh token") } });

    const instagram = await make({
        kind: "META", name: "MBA on Instagram", connectionId: meta.id,
        settings: { page: DEMO_PAGE, forms: [{ id: DEMO_FORMS[0].id, name: DEMO_FORMS[0].name }], leadSource: "Meta lead ads", makes: "BOTH", typeId: mba, mapping: [{ from: "which_course", to: "note" }], fixed: [{ to: "custom:course_interest", value: "MBA" }], spend: { connectionId: meta.id, accountId: "555001", campaigns: ["77"] } },
    });
    const search = await make({ kind: "GOOGLE_ADS", name: "B.Tech search ads", settings: { leadSource: "Google Ads", makes: "BOTH", typeId: btech, spend: { connectionId: google.id, accountId: "9998887776", campaigns: [] } } });
    const agency = await make({ kind: "AGENCY", name: "Demo Agency 1", settings: { makes: "BOTH", typeId: mba, mapping: [{ from: "Town", to: "custom:city" }, { from: "Percentage", to: "custom:twelfth_percentage" }, { from: "Counsellor remarks", to: "note" }], shows: ["STATUS", "CONTACTED", "ENROLLED"], pricePerLead: 250 } });
    const second = await make({ kind: "AGENCY", name: "Demo Agency 2", settings: { makes: "LEAD", pricePerLead: 180 } });

    // Their keys are made and forgotten: nothing is sent from outside.
    for (const source of [search, agency, second]) await newSourceKey(admin, source.id);

    // ---- Leads, each made as if it came that many days ago.
    let next = 700;
    const person = () => { const n = next++; return { name: `Demo Student ${n - 390}`, phone: demoPhone(n), email: `demo.student${n - 390}@example.com`, city: CITIES[n % CITIES.length] }; };
    const known = await sql<{ name: string; phone: string }>(`select name, phone from "Lead" where "tenantId" = $1 and "deletedAt" is null and phone like '+9112345%' and "createdAt" < now() - interval '30 days' order by "createdAt" desc, id limit 12`, [tenantId]);
    const happened = async (eventId: string, days: number) => {
        const back = `make_interval(mins => ${Math.round(days * 1440)})`;
        const [event] = await sql<{ leadId: string | null; leadResult: string | null; opportunityId: string | null; opportunityResult: string | null }>(`update "CaptureEvent" set "createdAt" = "createdAt" - ${back}, "finishedAt" = "finishedAt" - ${back} where id = $1 returning *`, [eventId]);
        await sql(`update "Activity" set "createdAt" = "createdAt" - ${back} where id::text in (select unnest(array["leadActivityId"::text, "opportunityActivityId"::text]) from "CaptureEvent" where id = $1)`, [eventId]);
        if (event?.leadResult === "CREATED") await sql(`update "Lead" set "createdAt" = "createdAt" - ${back} where id = $1`, [event.leadId]);
        if (event?.opportunityResult === "CREATED") await sql(`update "Opportunity" set "createdAt" = "createdAt" - ${back} where id = $1`, [event.opportunityId]);
        return event;
    };
    const send = async (source: typeof agency, sent: Parameters<typeof keep>[1], days: number) => {
        const kept = await keep(source, sent);
        if (kept.status === "WAITING") await processNow(tenantId, kept.id);
        return happened(kept.id, days);
    };
    const enrolled: Array<string | null> = [];
    for (let n = 0; n < 14; n++) {
        const who = n % 6 === 4 ? { ...person(), ...known[n % known.length] } : person();
        const event = await send(instagram, { values: { full_name: who.name, phone_number: who.phone, email: `demo.${n}@example.com`, city: who.city, which_course: n % 2 ? "MBA Finance" : "MBA Marketing" }, externalId: `9000000000${n}`, campaign: { campaign: "June intake", campaignId: "77", ad: n % 2 ? "Video of the campus" : "Placements", form: DEMO_FORMS[0].name, platform: "Instagram" } }, 26 - n * 1.8);
        if (n < 3) enrolled.push(event?.opportunityId ?? null);
    }
    for (let n = 0; n < 9; n++) {
        const who = person();
        const event = await send(search, { values: { "Full name": who.name, "Phone number": who.phone, Email: who.email, City: who.city }, externalId: `8000000000${n}`, campaign: { campaignId: "4410", clickId: `demo-click-${n}` } }, 24 - n * 2.6);
        if (n < 1) enrolled.push(event?.opportunityId ?? null);
    }
    await send(search, { values: { "Full name": "FirstName LastName", "Phone number": demoPhone(1300), City: "Pune" }, externalId: "test-1", test: true }, 25);
    await send(search, { values: { "Full name": "Demo Student 397", City: "Pune" }, externalId: "80000000099" }, 3.4);
    for (let n = 0; n < 5; n++) {
        const who = person();
        await agencyAnswer(second, { name: who.name, phone: who.phone, email: who.email, reference: `DA2-${1040 + n}` });
        const [event] = await sql<{ id: string }>(`select id from "CaptureEvent" where "sourceId" = $1 order by "createdAt" desc limit 1`, [second.id]);
        await happened(event.id, 15 - n * 3);
    }

    // ---- An agency with a page of its own and two files.
    const contact = await agencyPage.addContact(admin, agency.id, { email: "demo.agency@example.com", name: "Demo Agent" });
    await agencyPage.addContact(admin, agency.id, { email: "demo.agency.office@example.com", name: "Demo Agent 2" });
    const columns = ["Student Name", "Mobile No.", "Email", "Town", "Percentage", "Counsellor remarks"];
    const file = async (fileName: string, rows: Array<Record<string, string>>, by: Parameters<typeof startUpload>[2], days: number) => {
        const id = await startUpload(agency, { fileName, total: rows.length, columns }, by);
        await addRows(agency, id, { rows: rows.map((values, n) => ({ number: n + 2, values })), last: true });
        await processDue({ until: Date.now() + 60_000, tenantId }); await closeUploads();
        const events = await sql<{ id: string }>(`select id from "CaptureEvent" where "uploadId" = $1`, [id]);
        const done = []; for (const event of events) done.push(await happened(event.id, days));
        await sql(`update "CaptureUpload" set "createdAt" = "createdAt" - make_interval(mins => $2::int), "finishedAt" = "finishedAt" - make_interval(mins => $2::int) where id = $1`, [id, Math.round(days * 1440)]);
        return done;
    };
    const row = (who: { name: string; phone: string; email?: string; city?: string }, n: number) => ({ "Student Name": who.name, "Mobile No.": who.phone, ...(who.email ? { Email: who.email } : {}), Town: who.city ?? "Pune", Percentage: String(61 + ((n * 7) % 33)), "Counsellor remarks": n % 3 ? "Wants to visit the campus" : "Asked about the fees" });
    const june = await file("students-first-list.xlsx", [...Array.from({ length: 9 }, (_, n) => row(person(), n)), row(known[1], 9), row(known[3], 10), { "Student Name": "Demo Student 398", Town: "Pune" }], { userId: admin.id }, 12);
    await file("students-second-list.xlsx", [...Array.from({ length: 6 }, (_, n) => row(person(), n + 3)), row(known[5], 12), { "Student Name": "Demo Student 399", "Mobile No.": "12", Town: "Indore" }], { contactId: contact.id }, 2);
    enrolled.push(june[0]?.opportunityId ?? null);
    await sql(`update "CaptureContact" set "lastSeenAt" = now() - interval '2 days' where id = $1`, [contact.id]);

    // ---- Some of them were won.
    for (const id of enrolled.filter(Boolean)) await sql(`update "Opportunity" o set "stageId" = s.id, "closedAt" = now() - interval '1 day' from "StageDefinition" s where o.id = $1 and s."opportunityTypeId" = o."opportunityTypeId" and s."isWon"`, [id]);

    await sql(`update "CaptureSource" s set "lastReceivedAt" = (select max(e."createdAt") from "CaptureEvent" e where e."sourceId" = s.id) where s."tenantId" = $1`, [tenantId]);

    // ---- What they cost.
    const read = async (source: typeof agency, origin: string, campaign: [string, string], amount: (n: number) => number) => {
        for (let n = 1; n <= 25; n++) await sql(
            `insert into "CaptureSpend" (id, "tenantId", "sourceId", origin, "fromDay", "toDay", amount, "campaignId", "campaignName", clicks, impressions) values (gen_random_uuid(), $1, $2, $3, $4::date, $4::date, $5, $6, $7, $8, $9)`,
            [tenantId, source.id, origin, dayAgo(n), amount(n), campaign[0], campaign[1], 20 + ((n * 11) % 40), 700 + ((n * 131) % 900)]);
    };
    await read(instagram, "META", ["77", "June intake"], (n) => 380 + ((n * 37) % 240));
    await read(search, "GOOGLE_ADS", ["4410", "B.Tech search"], (n) => 450 + ((n * 53) % 300));
    await addSpend(admin, agency.id, { fromDay: dayAgo(30), toDay: dayAgo(1), amount: 3000, note: "Monthly fee" });

    // ---- Other spellings of two sources, for the page Sources.
    await otherSpelling("Meta lead ads", "Meta Ads", 8);
    await otherSpelling("Website", "website", 6);
}

/** The oldest leads of a source that came in by hand get another spelling of it. */
const otherSpelling = (from: string, to: string, count: number) => sql(
    `update "Lead" set source = $3 where id in (select l.id from "Lead" l where l."tenantId" = $1 and l.source = $2 and not exists (select 1 from "CaptureEvent" e where e."leadId" = l.id) order by l."createdAt", l.id limit $4)`, [tenantId, from, to, count]);
