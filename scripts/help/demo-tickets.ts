import { getCurrentUserById } from "../../src/lib/repositories/auth-admin-postgres";
import { runWithTenantContext } from "../../src/lib/db/tenant-context";
import { categoryConfigSchema } from "../../src/lib/internal-tickets/category";
import * as actions from "../../src/lib/server/internal-tickets/actions";
import { readTicketSettings, saveTicketCategory } from "../../src/lib/server/internal-tickets/categories";
import { sendTicketMessage } from "../../src/lib/server/internal-tickets/messages";
import { raiseTicket } from "../../src/lib/server/internal-tickets/raise";
import { sql } from "../demo/db";
import type { DemoPeople, DemoPersonKey } from "../demo/people";
import { HELP_WORKSPACE } from "./demo-names";

// Internal tickets for the help pictures: one of every state, with a chat, team notes, questions and a private one.
const tenantId = HELP_WORKSPACE.id;
type Who = Exclude<DemoPersonKey, "partner">;
type Part = string | { person: Who };
const NAMES: Record<Who, string> = { admin: "Demo Admin", head: "Demo Manager", senior: "Demo Counsellor 1", priya: "Demo Counsellor 2", arjun: "Demo Counsellor 3" };

export async function addTickets(people: DemoPeople) {
    const as = <T>(who: Who, work: (user: any) => Promise<T>) => runWithTenantContext({ tenantId, userId: people[who].userId, roleId: people[who].actor.roleId ?? null }, async () => work(await getCurrentUserById(people[who].userId)));
    const doc = (...parts: Part[]) => ({
        type: "doc", content: [{
            type: "paragraph",
            content: parts.map((part) => (typeof part === "string" ? { type: "text", text: part } : { type: "mention", attrs: { id: people[part.person].userId, label: NAMES[part.person] } })),
        }],
    });
    const say = (who: Who, id: string, ...parts: Part[]) => as(who, (user) => sendTicketMessage(user, id, { body: doc(...parts) }));
    const note = (who: Who, id: string, ...parts: Part[]) => as(who, (user) => sendTicketMessage(user, id, { kind: "NOTE", body: doc(...parts) }));

    // ---- Categories
    const { categories } = await as("admin", (user) => readTicketSettings(user));
    const users = (...keys: Who[]) => keys.map((key) => ({ kind: "USER" as const, targetId: people[key].userId, weight: 1 }));
    const save = async (name: string, input: Record<string, unknown>, config: Record<string, unknown> = {}) => {
        const old = categories.find((category) => category.name === name);
        return (await as("admin", (user) => saveTicketCategory(user, old?.id ?? null, { name, description: old?.description ?? null, config: categoryConfigSchema.parse(config), ...input }))).id;
    };
    const hours = (first: number | null, solve: number | null) => ({ firstReplyMinutes: first && first * 60, solveMinutes: solve && solve * 60 });
    const fees = await save("Fees and accounts", { targets: users("head", "admin") }, {
        deadlines: hours(4, 18), leadCardFields: ["name", "phone", "status", "ownerId"], sharing: { method: "FEWEST_OPEN" },
        questions: [
            { id: "receipt", label: "Receipt number", type: "TEXT", required: true },
            { id: "paidon", label: "Paid on", type: "DATE", required: true },
            { id: "amount", label: "Correct amount", type: "NUMBER" },
            { id: "howpaid", label: "How was it paid?", type: "CHOICE", options: ["Online", "Bank transfer", "Cash", "Cheque"] },
        ],
    });
    const documents = await save("Documents", { targets: users("senior", "arjun") }, {
        deadlines: hours(9, 27), raiserChooses: true,
        questions: [{ id: "paper", label: "Which paper?", type: "CHOICE", required: true, options: ["Admission letter", "Bonafide certificate", "Fee structure letter", "Transfer certificate"] }],
    });
    const it = await save("IT problem", { targets: users("admin"), visibility: "EVERYONE" }, { deadlines: hours(2, 9) });
    const discount = await save("Fee discount", { targets: users("head"), description: "A discount or more time to pay" }, {
        approval: { mode: "MANAGER" }, deadlines: hours(null, 9), questions: [{ id: "percent", label: "Discount in %", type: "NUMBER", required: true }],
    });
    const salary = await save("Salary and leave", { targets: users("head"), namedUserIds: [people.head.userId], visibility: "PRIVATE", description: "Only you and the people named for it can open these" }, { teamNotes: false });

    // ---- Tickets, oldest first
    const lead = (owner: Who, offset: number) => sql<{ id: string }>(`select id from "Lead" where "tenantId" = $1 and "deletedAt" is null and "ownerId" = $2 order by "createdAt" desc, id limit 1 offset $3`, [tenantId, people[owner].userId, offset]).then((rows) => rows[0]?.id);
    const opportunity = (await sql<{ id: string }>(`select o.id from "Opportunity" o join "Lead" l on l.id = o."leadId" where o."tenantId" = $1 and o."deletedAt" is null and l."deletedAt" is null and o."ownerId" = $2 order by o."createdAt" desc, o.id limit 1`, [tenantId, people.priya.userId]))[0]?.id;
    const raise = (who: Who, categoryId: string, subject: string, text: string, extra: Record<string, unknown> = {}) => as(who, (user) => raiseTicket(user, { categoryId, subject, body: doc(text), ...extra })).then((ticket) => ticket.id);
    const about = async (owner: Who, offset: number) => ({ linkType: "LEAD", linkId: await lead(owner, offset) });
    const receipt = (number: string, amount: number) => ({ answers: { receipt: number, paidon: "2026-12-21", amount, howpaid: "Online" } });
    /** Moves everything about the ticket back by `start` minutes; its messages are spread out until `last` minutes ago. */
    const happened = async (id: string, start: number, last: number) => {
        const columns = (await sql<{ name: string }>(`select column_name as name from information_schema.columns where table_schema = 'public' and table_name = 'InternalTicket' and udt_name = 'timestamptz'`)).map((row) => row.name);
        const late = new Set(["resolvedAt", "closedAt", "closeAt", "reopenUntil", "lastActivityAt", "updatedAt", "waitingSince"]);
        await sql(`update "InternalTicket" set ${columns.map((name) => `"${name}" = "${name}" - make_interval(mins => ${late.has(name) ? "$3::int" : "$2::int"})`).join(", ")} where id = $1`, [id, start, last]);
        await sql(`with placed as (select id, row_number() over (order by "createdAt", id) - 1 as n, count(*) over () - 1 as total from "InternalTicketMessage" where "ticketId" = $1)
                   update "InternalTicketMessage" m set "createdAt" = now() - make_interval(secs => 60.0 * ($2::int - ($2::int - $3::int) * p.n / greatest(p.total, 1.0)) - p.n) from placed p where p.id = m.id`, [id, start, last]);
        // The first reply is as old as the message it came with.
        await sql(`update "InternalTicket" t set "firstRepliedAt" = coalesce((select min(m."createdAt") from "InternalTicketMessage" m where m."ticketId" = t.id and m.kind = 'MESSAGE' and m."authorId" is distinct from t."raiserId" and m."authorId" is distinct from t."raisedForId" and m."createdAt" >= t."openedAt"), "firstRepliedAt") where t.id = $1 and t."firstRepliedAt" is not null`, [id]);
    };

    const closed = await raise("priya", documents, "Bonafide certificate for a bank loan", "The bank needs it for the education loan.", { answers: { paper: "Bonafide certificate" }, ...(await about("priya", 3)) });
    await as("senior", (user) => actions.takeTicket(user, closed, {})).catch(() => undefined);
    await say("senior", closed, "It is ready. You can collect it from the front desk.");
    await as("senior", (user) => actions.resolveTicket(user, closed, { note: "Certificate printed, signed and kept at the front desk." }));
    await as("priya", (user) => actions.confirmTicket(user, closed));
    await happened(closed, 8 * 1440, 6 * 1440);

    const late = await raise("arjun", fees, "Fee paid twice by mistake", "The student paid twice on the same day. Please return one payment.", { ...receipt("DEMO-2204", 25000), priority: "HIGH", ...(await about("arjun", 0)) });
    await say("arjun", late, "Any news on this one?");
    await happened(late, 3 * 1440, 200);

    const waiting = await raise("senior", documents, "Admission letter with the new course name", "The student moved from BBA to B.Com, so the letter needs the new course name.", { answers: { paper: "Admission letter" }, handlerId: people.arjun.userId, ...(await about("senior", 0)) });
    await say("arjun", waiting, "Please send the new application number, then I can print it.");
    await as("arjun", (user) => actions.waitForRaiser(user, waiting));
    await happened(waiting, 1500, 240);

    const resolved = await raise("priya", it, "Can't print from the front desk computer", "It says the printer is offline.");
    await say("admin", resolved, "Checking it now.");
    await as("admin", (user) => actions.resolveTicket(user, resolved, { note: "The printer had lost its connection. It is connected again and a test page came out." }));
    await happened(resolved, 1300, 95);

    const reopened = await raise("arjun", it, "Headset stops working during calls", "The sound goes after a few minutes.");
    await as("admin", (user) => actions.resolveTicket(user, reopened, { note: "New cable given." }));
    await as("arjun", (user) => actions.reopenTicket(user, reopened, { reason: "It happened again today with the new cable." }));
    await happened(reopened, 2900, 150);

    // Each of these waits for a yes from the person's manager.
    const asked = await raise("priya", discount, "10% discount for a second child", "The older sister studies here already.", { answers: { percent: 10 }, ...(opportunity ? { linkType: "OPPORTUNITY", linkId: opportunity } : {}) });
    await happened(asked, 130, 130);
    const refused = await raise("arjun", discount, "Two more months to pay the fee", "The family asked for more time.", { answers: { percent: 0 }, ...(await about("arjun", 1)) });
    await as("senior", (user) => actions.decideTicket(user, refused, { approve: false, reason: "Please offer the plan with three payments first." }));
    await happened(refused, 2 * 1440, 1600);

    const own = await raise("priya", salary, "Leave days shown wrongly in November", "Two days are counted twice.");
    await say("head", own, "Thank you, I will check it with the accounts team.");
    await happened(own, 1600, 1100);

    const unread = await raise("priya", documents, "Fee structure letter in two parts", "The parents want the fee shown for each half of the year.", { answers: { paper: "Fee structure letter" }, handlerId: people.senior.userId, ...(await about("priya", 1)) });
    await as("priya", (user) => sendTicketMessage(user, unread, { body: doc("Shall I also add the hostel fee?") }));
    await say("senior", unread, "Yes, please add it. The letter will be ready tomorrow morning.");
    await happened(unread, 400, 25);

    // The one the pictures show: about the lead at the top of the counsellor's list, with a chat and a team note.
    const main = await raise("priya", fees, "Fee receipt shows the wrong amount", "The student paid 45,000 but the receipt says 40,000. Can you send a corrected one?", { ...receipt("DEMO-2231", 45000), handlerId: null, ...(await about("priya", 0)) });
    const [{ handlerId }] = await sql<{ handlerId: string }>(`select "handlerId" from "InternalTicket" where id = $1`, [main]);
    if (handlerId !== people.head.userId) await as("admin", (user) => actions.reassignTicket(user, main, { kind: "USER", id: people.head.userId, reason: "Knows this student" }));
    await say("head", main, "Thanks, I can see both amounts. When did the student pay the last part?");
    await say("priya", main, "On 21 December, by bank transfer.");
    await note("head", main, "The 5,000 was booked under another name. ", { person: "admin" }, ", can you move it?");
    await note("admin", main, "Done. The receipt can be printed again now.");
    await say("head", main, "Found it. You will get the corrected receipt today.");
    await as("admin", (user) => actions.addTicketFollowers(user, main, { userIds: [people.senior.userId] })).catch(() => undefined);
    await happened(main, 190, 12);
}
