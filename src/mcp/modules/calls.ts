import { z } from "zod";
import { CALL_REPORT_KEYS, type CallReportKey } from "@/lib/call-report-keys";
import { isReportOfHiddenField } from "@/lib/report-access";
import { listRecordCalls, readCall, type Call } from "@/lib/server/mcp/calls";
import { getCallReportForTenant, parseCallReportFilters } from "@/lib/server/reports/calls";
import { callStatusLabel, formatCallDuration } from "@/components/records/call-words";
import { compact, cut, pageInput, pageOf, personId, plainId, recordId } from "@/mcp/inputs";
import { recordLink } from "@/mcp/links";
import { defineTool, ToolError, type McpModule } from "@/mcp/types";

type Row = Record<string, any>;
const EVERYONE = ["PERSON", "AGENT"] as const;
const DIRECTIONS: Record<string, string> = { INBOUND: "incoming", OUTBOUND: "outgoing" };

function callShape(call: Call) {
  return compact({
    id: call.id, direction: DIRECTIONS[String(call.direction ?? "").toUpperCase()], status: callStatusLabel(call.status), seconds: call.duration, length: formatCallDuration(call.duration), ringSeconds: call.ringSeconds,
    startedAt: call.startedAt, endedAt: call.endedAt, agent: call.agentId ? compact({ id: call.agentId, name: call.agent }) : null, recordingInCrm: call.recorded || null,
    logged: call.outcomes.map((entry) => compact({ ...entry, notes: cut(entry.notes, 2_000) })),
  });
}

// --- The report's figures. Named one by one: a new column of a report never appears here by itself. ---

const NAMES = ["person", "team", "day", "outcome", "subOutcome", "source", "type", "interest", "reason", "stage"] as const;
const IDS = ["personId", "teamId", "outcomeId", "subOutcomeId", "typeId"] as const;
const FIGURES = [
  "calls", "made", "received", "finished", "connected", "good", "talkSeconds", "leadsCalled", "undisposed", "dispositions", "linked", "unlinked", "followUpsSet",
  "due", "done", "onTime", "late", "missed", "upcoming", "workDays", "workSeconds", "callsPerHour", "longestGapSeconds", "firstCallAt", "lastCallAt",
  "movedForward", "won", "lost", "newLeads", "firstResponseMinutes", "lateFirstResponses", "previousCalls", "previousConnected", "previousFinished", "previousTalkSeconds", "previousDispositions",
  "leads", "neverCalled", "neverConnected", "notFollowedUp", "callbackMissed", "averageAgeDays", "oldestNeverCalledDays", "limitDays", "reached", "givenUp", "trying", "averageAttempts", "attemptsWhenGivenUp", "attempts",
  "missedCalls", "calledBack", "gotThrough", "waiting", "minutesToCallBack", "withinHour", "moved", "daysToMove", "daysToWin", "count", "hour", "weekday",
] as const;
const LISTS = ["people", "teams", "outcomes", "subOutcomes", "sources", "types", "interest", "lostReasons", "hours", "weekdays", "stages", "buckets"] as const;
const DAYS_SHOWN = 62;

function figures(row: Row, outcomeName: (id: string) => string) {
  const result: Row = {};
  for (const key of IDS) if (typeof row[key] === "string") result[key] = row[key];
  for (const key of NAMES) if (typeof row[key] === "string") result[key] = key === "person" && row[key].includes("@") ? "(no name)" : cut(row[key], 200);
  for (const key of FIGURES) {
    const value = row[key];
    if (typeof value === "number") result[key] = Math.round(value * 100) / 100;
    else if (value instanceof Date || (typeof value === "string" && key.endsWith("CallAt"))) result[key] = value;
  }
  if (row.byOutcome && typeof row.byOutcome === "object") result.byOutcome = Object.entries(row.byOutcome).map(([id, count]) => ({ outcome: outcomeName(id), count }));
  return compact(result);
}

function reportShape(report: Row) {
  const names = new Map<string, string>((Array.isArray(report.outcomes) ? report.outcomes : []).map((row: Row) => [String(row.outcomeId ?? ""), String(row.outcome)]));
  const read = (row: Row) => figures(row, (id) => names.get(id) ?? "No outcome chosen");
  const days = Array.isArray(report.days) ? report.days : [];
  return compact({
    period: compact({ from: report.period?.from, to: report.period?.to, basis: report.period?.basis, note: report.period?.note }),
    filtersNotUsed: report.ignored, goodConversationSeconds: report.goodConversationSeconds, lengthIsTalkTimeOnly: report.talkTimeOnly ?? null,
    totals: report.totals ? read(report.totals) : null, teamAverage: report.average ? read(report.average) : null,
    previousPeriod: report.previousPeriod ? { from: report.previousPeriod.from, to: report.previousPeriod.to } : null,
    ...Object.fromEntries(LISTS.map((key) => [key, Array.isArray(report[key]) ? report[key].map(read) : null])),
    days: days.length <= DAYS_SHOWN ? days.map(read) : null,
    note: days.length > DAYS_SHOWN ? `The figures by day are left out for more than ${DAYS_SHOWN} days. Ask for a shorter period to see them.` : null,
  });
}

const REPORT_HELP: Record<CallReportKey, string> = {
  counsellor_day_summary: "each person's calls, outcomes, follow-ups and working time", counsellor_performance: "each person compared with the period before", call_log: "calls made and received",
  calls_by_hour: "when calls get through", disposition_summary: "outcomes by person, source and type", disposition_log: "outcomes by day", call_disposition_gaps: "answered calls without an outcome",
  lead_coverage: "open leads never called or not followed up", call_attempts: "attempts until a lead is reached", callback_follow_up: "promised callbacks kept or missed", missed_calls: "missed calls and callbacks", disposition_results: "what became of leads by outcome",
};

export const callsModule: McpModule = {
  key: "calls",
  label: "Phone calls",
  tools: [
    defineTool({
      name: "list_calls",
      title: "List a record's calls",
      description: "The phone calls of one lead or opportunity, newest first (the latest 100): direction, result, length, who spoke, and the outcome that was logged. Never a recording.",
      version: 1, level: "read", callers: EVERYONE, workspaceModules: ["TELEPHONY"], permission: { none: "The record itself has to be open to the account, with its module's level." }, choices: ["recordType"],
      input: z.strictObject({ recordType: z.enum(["LEAD", "OPPORTUNITY"]), recordId: recordId("(?:lead|opportunity)", "The lead's or opportunity's id"), ...pageInput }),
      async run({ reader }, input) {
        const all = await listRecordCalls(reader, input.recordType, input.recordId);
        const shown = all.slice((input.page - 1) * input.limit, input.page * input.limit);
        return {
          data: { ...pageOf({ total: all.length, page: input.page, last_page: Math.max(1, Math.ceil(all.length / input.limit)) }), calls: shown.map(callShape) },
          recordType: input.recordType, recordIds: [input.recordId], count: Math.max(1, shown.length),
        };
      },
    }),
    defineTool({
      name: "get_call",
      title: "Open a call",
      description: "One phone call with its record, length, result, who spoke and the outcome that was logged. Never the recording.",
      version: 1, level: "read", callers: EVERYONE, workspaceModules: ["TELEPHONY"], permission: { none: "The call's lead or opportunity has to be open to the account, with its module's level." },
      input: z.strictObject({ callId: plainId("The call's id, from list_calls") }),
      async run({ caller, reader }, { callId }) {
        const found = await readCall(reader, callId);
        return {
          data: compact({
            ...callShape(found.call), ...(caller.showContacts ? { fromNumber: found.from, toNumber: found.to } : {}),
            lead: found.leadId ? { id: found.leadId, url: recordLink("lead", found.leadId) } : null,
            opportunity: found.opportunityId ? { id: found.opportunityId, url: recordLink("opportunity", found.opportunityId) } : null,
          }),
          recordType: "CALL", recordIds: [found.call.id],
        };
      },
    }),
    defineTool({
      name: "get_call_report",
      title: "Get a call report",
      description: `Totals of the CRM's call reports, by person, team and day, for the people this account may see. Reports: ${CALL_REPORT_KEYS.map((key) => `${key} (${REPORT_HELP[key]})`).join("; ")}.`,
      version: 1, level: "read", callers: EVERYONE, workspaceModules: ["TELEPHONY"], permission: { module: "reports", need: "read" }, choices: ["report", "direction"],
      input: z.strictObject({
        report: z.enum(CALL_REPORT_KEYS as [CallReportKey, ...CallReportKey[]]), from: z.iso.date().optional().describe("First day, e.g. 2026-12-01. Without days, all time."), to: z.iso.date().optional().describe("Last day"),
        person: personId.optional().describe("Only this person's calls"), teamId: plainId("Only this team, from list_teams").optional(), direction: z.enum(["INBOUND", "OUTBOUND"]).optional(),
        outcomeId: plainId("Only this outcome, from list_call_outcomes").optional(), source: z.string().trim().min(1).max(200).optional().describe("Only leads of this source"), opportunityTypeId: plainId("Only this type, from list_opportunity_types").optional(),
      }),
      async run({ reader }, input) {
        if (input.from && input.to && input.from > input.to) throw new ToolError("The first day is after the last day.");
        if (isReportOfHiddenField(reader, input.report)) throw new Error("FORBIDDEN");
        const params = new URLSearchParams();
        for (const [name, value] of [["from", input.from], ["to", input.to], ["owner", input.person], ["team", input.teamId], ["direction", input.direction], ["outcome", input.outcomeId], ["source", input.source], ["type", input.opportunityTypeId]] as const) if (value) params.set(name, value);
        const report = await getCallReportForTenant(reader as never, input.report, parseCallReportFilters(params, reader.id));
        return { data: { report: input.report, ...reportShape(report) }, count: 0 };
      },
    }),
  ],
};
