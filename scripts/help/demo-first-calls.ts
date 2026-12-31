import { randomUUID } from "crypto";
import { getCurrentUserById } from "../../src/lib/repositories/auth-admin-postgres";
import { runWithTenantContext } from "../../src/lib/db/tenant-context";
import { BOOKING_START } from "../../src/lib/booking/settings";
import { FIRST_RULE } from "../../src/lib/first-call/rules";
import * as pages from "../../src/lib/server/booking/pages";
import { createCallCampaignForTenant } from "../../src/lib/server/call-campaigns";
import { createRule } from "../../src/lib/server/first-call/settings";
import { istAt, sql } from "../demo/db";
import type { DemoPeople } from "../demo/people";
import { HELP_WORKSPACE } from "./demo-names";

// First calls, booking pages, booked calls, a campaign that dials by itself and results for the ads, for the help pictures.
// Written straight into the tables: nobody is called and nothing is sent. The calls that wait are offered to the third
// counsellor, whom no picture signs in, so that no other picture gets the offer window.
const tenantId = HELP_WORKSPACE.id, MINUTE = 60_000;
const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE).toISOString();
const later = (iso: string, minutes: number) => new Date(Date.parse(iso) + minutes * MINUTE).toISOString();

export async function addFirstCalls(people: DemoPeople) {
    const admin = (await getCurrentUserById(people.admin.userId)) as never as Parameters<typeof createRule>[0];
    await runWithTenantContext({ tenantId, userId: people.admin.userId, roleId: people.admin.actor.roleId ?? null }, async () => {
        for (const table of ["FirstCall", "FirstCallRule", "FirstCallSetting", "Booking", "BookingPage", "BookingHost"]) await sql(`delete from "${table}" where "tenantId" = $1`, [tenantId]);
        const [first, second, third] = [people.senior.userId, people.priya.userId, people.arjun.userId], team = people.teamId;
        const settings = { ...FIRST_RULE, people: { from: "TEAM" as const, teamId: team, userIds: [], ownerFirst: true } };
        const rule = (name: string, more: object, own: object = {}) => createRule(admin, { name, isActive: true, module: "LEAD", opportunityTypeId: null, starts: ["NEW"], conditions: [], settings: { ...settings, ...own }, ...more } as never);
        const website = await rule("Website and ads", { starts: ["NEW", "REPEAT"], conditions: [{ field: "source", operator: "in", value: ["Website", "Google Ads", "Meta lead ads"] }] });
        const missed = await rule("Missed calls", { starts: ["MISSED_CALL"] }, { unknownCallers: true, seconds: 45 });
        await rule("Everything else", { isActive: false }, { order: "TURNS", turns: 5 });

        const leads = await sql<{ id: string; ownerId: string }>(`select id, "ownerId" from "Lead" where "tenantId" = $1 and "deletedAt" is null and phone is not null order by "createdAt" desc limit 60`, [tenantId]);
        let next = 0;
        const call = async (row: Record<string, unknown>, offers: Array<{ userId: string; kind?: string; status: string; at: string; answered?: string }> = []) => {
            const id = randomUUID(), at = row.openSince as string;
            const values: Record<string, unknown> = { id, tenantId, ruleId: website, ruleName: "Website and ads", settings: JSON.stringify(settings), leadId: leads[next++]!.id, start: "NEW", trySince: at, createdAt: at, ...row };
            const keys = Object.keys(values);
            await sql(`insert into "FirstCall" (${keys.map((key) => `"${key}"`).join(", ")}) values (${keys.map((_, n) => `$${n + 1}`).join(", ")})`, Object.values(values));
            for (const offer of offers) {
                const offerId = randomUUID();
                await sql(`insert into "FirstCallOffer" (id, "tenantId", "firstCallId", "leadId", "userId", kind, status, "offeredAt", "answeredAt", "seenAt") values ($1, $2, $3, (select "leadId" from "FirstCall" where id = $3), $4, $5, $6, $7, $8, $7)`,
                    [offerId, tenantId, id, offer.userId, offer.kind ?? "TURN", offer.status, offer.at, offer.answered ?? null]);
                // The offer window comes up with this notification.
                if (offer.status === "OPEN") await sql(`insert into "Notification" (id, "tenantId", "userId", title, message, data, category, "isRead", "createdAt") values ($1, $2, $3, 'New lead to call', 'Open the CRM to take the call.', $4::jsonb, 'CALLS', false, now())`,
                    [offerId, tenantId, offer.userId, JSON.stringify({ type: "FIRST_CALL", firstCallId: id, offerId, link: `/dashboard/call-center/new-leads?call=${id}` })]);
            }
        };
        // ---- Waiting now, and later
        const now = [ago(1), ago(4), ago(13)] as const;
        await call({ status: "OFFERING", openSince: now[0], nextAt: ago(-60) }, [{ userId: third, kind: "ALL", status: "OPEN", at: now[0] }]);
        await call({ status: "CALLING", openSince: now[1], takenBy: third, takenAt: ago(2), firstTakenAt: ago(2), calls: 1, nextAt: ago(-60) }, [{ userId: second, status: "MISSED", at: now[1], answered: ago(3) }, { userId: third, status: "TAKEN", at: ago(3), answered: ago(2) }]);
        await call({ status: "OFFERING", openSince: now[2], start: "MISSED_CALL", ruleId: missed, ruleName: "Missed calls", nextAt: ago(-60) }, [{ userId: third, status: "MISSED", at: now[2], answered: ago(12) }]);
        await call({ status: "WAITING", openSince: ago(70), tryNo: 1, calls: 1, takenBy: second, firstTakenAt: ago(68), nextAt: ago(-22) }, [{ userId: second, status: "TAKEN", at: ago(69), answered: ago(68) }]);
        await call({ status: "WAITING", openSince: ago(200), tryNo: 2, calls: 2, takenBy: first, firstTakenAt: ago(197), nextAt: istAt(-1, 10) }, [{ userId: first, status: "TAKEN", at: ago(199), answered: ago(197) }]);
        // ---- The last two weeks
        const team3 = [first, second, third], ends = ["REACHED", "REACHED", "REACHED", "NO_ANSWER", "REACHED", "REACHED", "REPLIED", "REACHED", "BOOKED", "REACHED"];
        for (let n = 0; n < 44; n++) {
            const at = istAt(1 + (n % 14), 9 + ((n * 5) % 9), (n * 17) % 60), who = team3[(n * 2 + (n % 5 === 0 ? 1 : 0)) % 3]!, other = team3[(team3.indexOf(who) + 1) % 3]!, end = ends[n % ends.length]!;
            const waited = n % 6 === 0 ? 9 + (n % 7) : 0.6 + (n % 4) * 0.8, taken = later(at, waited), slow = n % 6 === 0, tryNo = end === "NO_ANSWER" ? 4 : end === "REACHED" ? [0, 0, 1, 0, 0, 2, 0, 1][n % 8]! : 1;
            const reached = later(taken, tryNo * 62 + 1), over = end === "NO_ANSWER" ? later(at, 25 * 60) : end === "REACHED" ? reached : later(taken, 50);
            await call({
                leadId: leads[next % leads.length]!.id, ruleId: n % 7 === 3 ? missed : website, ruleName: n % 7 === 3 ? "Missed calls" : "Website and ads", start: n % 7 === 3 ? "MISSED_CALL" : n % 9 === 4 ? "REPEAT" : "NEW",
                status: "ENDED", openSince: at, tryNo, calls: tryNo + 1, takenBy: who, takenAt: taken, firstTakenAt: taken, endedAt: over, endReason: end, ...(end === "REACHED" ? { reachedAt: reached, reachedBy: who } : {}),
            }, [...(slow ? [{ userId: other, status: n % 4 === 0 ? "DECLINED" : "MISSED", at, answered: later(at, 1) }] : []), { userId: who, status: "TAKEN", at: later(taken, -0.4 - (n % 3) * 0.2), answered: taken }]);
        }

        // ---- Booking pages and what is booked
        const make = async (input: { kind: "TEAM"; teamId: string } | { kind: "PERSON"; userId: string }, name: string, slug: string, own: object) => {
            const id = await pages.createPage(admin as never, { ...input, name } as never), page = (await pages.pageById(tenantId, id))!;
            await pages.savePage(admin as never, id, { version: page.version, slug, isActive: true, settings: { ...BOOKING_START, ...own } } as never);
            return id;
        };
        const both = { PHONE: { on: true, minutes: 15 }, MEETING: { on: true, minutes: 30 } };
        for (const userId of team3) await pages.saveHost(admin as never, userId, { meetingUrl: "https://meet.example.com/admissions" } as never);
        const teamPage = await make({ kind: "TEAM", teamId: team }, "Talk to admissions", "demo-admissions", { kinds: both, text: "Ask about courses, fees and scholarships. We call you at the time you choose." });
        await make({ kind: "PERSON", userId: first }, "Demo Counsellor 1", "demo-counsellor-1", {});
        const booked = async (n: number, userId: string, startsAt: string, status: string, kind: "PHONE" | "MEETING", note: string | null = null) => sql(
            `insert into "Booking" (id, "tenantId", "pageId", "userId", "leadId", kind, "startsAt", "endsAt", name, email, phone, note, status, "meetingUrl", "tokenHash", "bookedBy", "timeZone", "createdAt")
             select $1, $2, $3, $4, l.id, $5, $6, $7, l.name, l.email, l.phone, $8, $9, $10, $1, $11, 'Asia/Kolkata', now() - interval '2 days' from "Lead" l where l.id = $12`,
            [randomUUID(), tenantId, teamPage, userId, kind, startsAt, later(startsAt, kind === "PHONE" ? 15 : 30), note, status, kind === "MEETING" ? "https://meet.example.com/admissions" : null, n % 3 ? "VISITOR" : "STAFF", leads[20 + n]!.id]);
        const notes = ["Is the hostel fee included?", null, "I want to change from science to commerce.", null];
        for (let n = 0; n < 7; n++) await booked(n, team3[n % 3]!, istAt(-1 - Math.floor(n / 2), 10 + ((n * 3) % 7), n % 2 ? 30 : 0), "BOOKED", n % 3 === 1 ? "MEETING" : "PHONE", notes[n % 4]!);
        for (let n = 7; n < 20; n++) await booked(n, team3[n % 3]!, istAt(1 + (n % 9), 11 + (n % 6)), n % 6 === 0 ? "MISSED" : n % 8 === 0 ? "CANCELLED" : n === 19 ? "BOOKED" : "DONE", n % 4 === 1 ? "MEETING" : "PHONE");

        // ---- A campaign that goes on by itself, and results for the ads
        const campaign = await createCallCampaignForTenant(admin as never, { name: "Scholarship reminder", description: "Students who asked about a scholarship", audienceType: "MANUAL", assignedTeamId: team } as never) as { id: string };
        await sql(`update "CallCampaign" set status = 'ACTIVE', dialler = 'AUTO', "diallerPause" = 10 where id = $1`, [campaign.id]);
        for (const [n, lead] of leads.slice(40, 58).entries()) await sql(`insert into "CallCampaignMember" (id, "tenantId", "campaignId", "leadId", status, attempts, "lastAttemptAt") values ($1, $2, $3, $4, $5, $6, $7)`,
            [randomUUID(), tenantId, campaign.id, lead.id, n < 6 ? "COMPLETED" : "PENDING", n < 6 ? 1 : 0, n < 6 ? ago(30 + n * 7) : null]);
        await adResults(people.admin.userId);
    });
}

/** The results of the Google source of demo-sources.ts: which of its leads applied or enrolled. */
async function adResults(adminId: string) {
    const [source] = await sql<{ id: string; typeId: string }>(`select id, settings->>'typeId' as "typeId" from "CaptureSource" where "tenantId" = $1 and kind = 'GOOGLE_ADS' order by "createdAt" limit 1`, [tenantId]);
    const [google] = await sql<{ id: string }>(`select id from "CaptureConnection" where "tenantId" = $1 and kind = 'GOOGLE_ADS' limit 1`, [tenantId]);
    if (!source || !google) return;
    const stages = await sql<{ id: string; name: string; isWon: boolean }>(`select id, name, "isWon" from "StageDefinition" where "tenantId" = $1 and "opportunityTypeId" = $2 and "archivedAt" is null and ("isWon" or not "isClosed") order by "order"`, [tenantId, source.typeId]);
    const applied = stages.find((stage) => /appl/i.test(stage.name)) ?? stages[Math.floor(stages.length / 2)]!, since = ago(12 * 1440), planId = randomUUID();
    const results = [
        { when: { kind: "STAGE", typeId: source.typeId, stageId: applied.id }, name: "Application sent", action: { id: "61001", name: "Application sent" }, value: { kind: "NONE" }, since },
        { when: { kind: "WON", typeId: source.typeId }, name: "Enrolled", action: { id: "61002", name: "Enrolled" }, value: { kind: "AMOUNT" }, since },
    ];
    await sql(`insert into "AdResultPlan" (id, "tenantId", "sourceId", "connectionId", "isActive", settings, "startedAt", "lastSentAt", "createdBy") values ($1, $2, $3, $4, true, $5::jsonb, $6, $7, $8)`,
        [planId, tenantId, source.id, google.id, JSON.stringify({ account: { id: "9998887776", name: "Demo Institute search ads" }, dataset: null, results }), since, ago(25), adminId]);
    const leads = await sql<{ leadId: string; opportunityId: string | null }>(`select "leadId", max("opportunityId") as "opportunityId" from "CaptureEvent" where "tenantId" = $1 and "sourceId" = $2 and "leadId" is not null group by "leadId" order by "leadId" limit 6`, [tenantId, source.id]);
    for (const [n, lead] of leads.entries()) {
        const won = n === 2, status = n === 0 ? "WAITING" : n === 4 ? "LEFT_OUT" : "SENT", at = ago(n === 0 ? 2 : 300 * n + 40);
        await sql(`insert into "AdResult" (id, "tenantId", "planId", "leadId", "opportunityId", "resultKey", "eventName", "happenedAt", value, status, reason, attempts, "nextAttemptAt", "sentAt", "createdAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $8)`,
            [randomUUID(), tenantId, planId, lead.leadId, lead.opportunityId, won ? `w:${source.typeId}` : `g:${applied.id}`, won ? "Enrolled" : "Application sent", at, won ? 120000 : null, status, status === "LEFT_OUT" ? "Marked as do not contact, or on a list of people who don't want to be contacted." : null, status === "SENT" ? 1 : 0, status === "WAITING" ? ago(-1) : null, status === "SENT" ? later(at, 2) : null]);
    }
}
