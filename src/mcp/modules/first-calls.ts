import { z } from "zod";
import { appBaseUrlString } from "@/lib/app-url";
import { BOOKING_KINDS } from "@/lib/booking/settings";
import { startText, stateOf, tryLine } from "@/lib/first-call/words";
import type { Named } from "@/lib/first-call/view";
import { listBookings } from "@/lib/server/booking/staff";
import { listFirstCalls } from "@/lib/server/first-call/list";
import { compact, cut, pageOf, personId, plainId } from "@/mcp/inputs";
import { recordLink } from "@/mcp/links";
import { defineTool, type McpModule } from "@/mcp/types";

// Who waits for a first call, and which calls and meetings are booked. AI apps read both; nobody is called, asked or
// booked from here (owner, 31 Dec 2026). The people and records are those of the CRM's own New leads and Bookings pages.

const page = { page: z.int().min(1).max(10_000).default(1).describe("50 are shown per page") };
const NOW = { now: "NOW", later: "LATER", ended: "ENDED" } as const, WHEN = { coming: "COMING", no_result_yet: "OPEN", past: "PAST", cancelled: "CANCELLED" } as const;
const BOOKING_STATE = { BOOKED: "booked", CANCELLED: "cancelled", DONE: "took place", MISSED: "they didn't come" } as const;
const KIND: Record<(typeof BOOKING_KINDS)[number], string> = { PHONE: "phone call", MEETING: "online meeting" };
/** A colleague without a name has an email address in its place, which an AI app doesn't get. */
const staff = (person: Named | null) => (person ? { id: person.id, name: person.name.includes("@") ? "(no name)" : person.name } : null);
const pagesOf = (total: number, at: number, size: number) => pageOf({ total, page: at, last_page: Math.max(1, Math.ceil(total / size)) });
const linked = (type: "lead" | "opportunity", id: string | null) => (id ? { id, url: recordLink(type, id) } : null);

export const firstCallsModule: McpModule = {
  key: "firstCalls",
  label: "New leads to call, and bookings",
  tools: [
    defineTool({
      name: "list_first_calls",
      title: "List leads waiting for a first call",
      description: "New leads the CRM is getting called: who waits now and how long, who is being asked, whose turn is later (the next try or working time), or how those of the last 30 days ended. Only those this person sees in the CRM. It starts, takes and gives away nothing. For totals use run_report with first_calls.",
      version: 1, level: "read", callers: ["PERSON"], workspaceModules: ["TELEPHONY"], permission: { module: "leads", need: "read" }, choices: ["show"],
      input: z.strictObject({ show: z.enum(["now", "later", "ended"]).default("now"), teamId: plainId("Only this team, from list_teams").optional(), ...page }),
      async run({ caller, reader }, input) {
        const view = NOW[input.show], found = await listFirstCalls(reader as never, new URLSearchParams({ view, page: String(input.page), ...(input.teamId ? { teamId: input.teamId } : {}) }));
        return {
          data: {
            waitingNow: found.counts.NOW, later: found.counts.LATER, endedLast30Days: found.counts.ENDED, show: input.show, ...pagesOf(found.counts[view], found.page, found.pageSize),
            firstCalls: found.calls.map((call) => compact({
              id: call.id, person: cut(call.person.name, 200), about: cut(call.person.about, 300), source: call.person.source, ...(caller.showContacts ? { phone: call.phone } : {}),
              state: stateOf(call).label, startedBy: startText(call), rule: call.ruleName, call: tryLine(call), waitingSince: call.openSince, nextCallAt: call.nextAt, asked: call.asked.length ? call.asked.map(staff) : null,
              owner: staff(call.owner), takenBy: staff(call.taken), firstCalledAt: call.firstTakenAt, endedAt: call.endedAt, note: cut(call.endNote, 500), voiceBotNotes: cut(call.notes, 1_000), lead: linked("lead", call.leadId), opportunity: linked("opportunity", call.opportunityId),
            })),
            url: `${appBaseUrlString()}/dashboard/call-center/new-leads`,
          },
          recordType: "LEAD", recordIds: [...new Set(found.calls.flatMap((call) => (call.leadId ? [call.leadId] : [])))], count: Math.max(1, found.calls.length),
        };
      },
    }),
    defineTool({
      name: "list_bookings",
      title: "List booked calls and meetings",
      description: "Phone calls and online meetings booked on the CRM's booking pages: coming ones, those that are over without a result, past or cancelled ones. A person sees their own, a manager their people's. It books, moves and cancels nothing.",
      version: 1, level: "read", callers: ["PERSON"], workspaceModules: ["TELEPHONY"], permission: { module: "leads", need: "read" }, choices: ["show"],
      input: z.strictObject({ show: z.enum(["coming", "no_result_yet", "past", "cancelled"]).default("coming"), person: personId.optional().describe("Only with this colleague"), teamId: plainId("Only this team, from list_teams").optional(), ...page }),
      async run({ caller, reader }, input) {
        const found = await listBookings(reader as never, new URLSearchParams({ when: WHEN[input.show], page: String(input.page), ...(input.person ? { userId: input.person === "me" ? reader.id : input.person } : {}), ...(input.teamId ? { teamId: input.teamId } : {}) }));
        return {
          data: {
            show: input.show, timeZone: found.zone, ...pagesOf(found.total, found.page, found.pageSize),
            bookings: found.bookings.map((booking) => compact({
              id: booking.id, kind: KIND[booking.kind], startsAt: booking.startsAt, endsAt: booking.endsAt, state: BOOKING_STATE[booking.status], person: cut(booking.person.name, 200), ...(caller.showContacts ? { phone: booking.person.phone, email: booking.person.email } : {}),
              with: staff(booking.host), bookedBy: booking.bookedBy === "STAFF" ? "staff" : "the person", page: booking.page, note: cut(booking.note, 1_000), lead: linked("lead", booking.leadId), opportunity: linked("opportunity", booking.opportunityId),
            })),
            url: `${appBaseUrlString()}/dashboard/call-center/bookings`,
          },
          recordType: "LEAD", recordIds: [...new Set(found.bookings.flatMap((booking) => (booking.leadId ? [booking.leadId] : [])))], count: Math.max(1, found.bookings.length),
        };
      },
    }),
  ],
};
