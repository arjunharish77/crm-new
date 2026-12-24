import { NO_REPORT_FILTERS, type ReportFilters } from "@/lib/server/report-scope";
import { REPORT_ROW_LIMIT, ReportTooLargeError } from "@/lib/server/report-too-large";
import { callMeasures, dispositionMeasures } from "@/lib/server/reports/calls/facts";
import { CallSql, countBy, loadCallEnv, NO_CALL_FILTERS, type ReportUser } from "@/lib/server/reports/calls/query";

// Calls and dispositions for the older reports (Call results, own and team performance), counted
// by the same module as CP1–CP12, so no two reports give a person different numbers.

export type CallRow = { id: string; provider: string; direction: string; status: string; duration: number | null; agentId: string | null };

/** People's calls one by one, how many calls voice bots made, and what a good conversation is here. */
export async function loadCallRows(user: ReportUser, filters: ReportFilters = NO_REPORT_FILTERS) {
  const env = await loadCallEnv(user, null, { ...NO_CALL_FILTERS, ...filters });
  const [calls, bots] = [new CallSql(env), new CallSql(env)];
  await calls.addCalls();
  await bots.addCalls({ name: "bot_calls", bots: true });
  const [rows, [bot]] = await Promise.all([
    // One call past the limit shows there are too many to hold, as reportRows does for records.
    calls.run<CallRow>(`select f.id, f.provider, case when f.incoming then 'INBOUND' else 'OUTBOUND' end as direction, f.status, f.seconds as duration, f.person as "agentId" from calls f limit ${REPORT_ROW_LIMIT + 1}`),
    bots.run<{ count: number }>(`select count(*)::int as count from bot_calls`),
  ]);
  if (rows.length > REPORT_ROW_LIMIT) throw new ReportTooLargeError();
  return { rows, botCalls: bot?.count ?? 0, goodConversationSeconds: env.settings.goodConversationSeconds };
}

export type PersonCalls = { calls: number; connected: number; dispositions: number };

/** Each person's calls and dispositions in the period; "" is nobody's. */
export async function loadPersonCalls(user: ReportUser, filters: ReportFilters = NO_REPORT_FILTERS): Promise<Map<string, PersonCalls>> {
  const env = await loadCallEnv(user, null, { ...NO_CALL_FILTERS, ...filters });
  const [first, second] = [new CallSql(env), new CallSql(env)];
  await first.addCalls();
  await second.addDispositions();
  const [calls, dispositions] = await Promise.all([countBy(first, "calls", callMeasures(env)), countBy(second, "dispositions", dispositionMeasures(env))]);
  return new Map([...new Set([...calls.people.keys(), ...dispositions.people.keys()])].map((id) => [id, {
    calls: calls.people.get(id)?.calls ?? 0, connected: calls.people.get(id)?.connected ?? 0, dispositions: dispositions.people.get(id)?.dispositions ?? 0,
  }]));
}
