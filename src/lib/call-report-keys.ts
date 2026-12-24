// The call, disposition and counsellor reports CP1–CP12 (docs/crm/modules/reports-analytics.md).
// Client-safe: the catalog, the screens, the access rules and the server share this list.

export type CallFilterName = "direction" | "outcome" | "source" | "type";
export type CallListName = "calls" | "dispositions" | "callbacks" | "coverage" | "attempts" | "missed" | "results";

export type CallReportDefinition = {
  id: string; // CP1–CP12
  /** The filters this report can use besides person and team. */
  dates: boolean;
  filters: CallFilterName[];
  /** The record lists behind its numbers, first one open. */
  lists: CallListName[];
};

const ALL: CallFilterName[] = ["direction", "outcome", "source", "type"];
const LEAD_ONLY: CallFilterName[] = ["source", "type"];

export const CALL_REPORTS = {
  counsellor_day_summary: { id: "CP1", dates: true, filters: ALL, lists: ["calls", "dispositions", "callbacks"] },
  counsellor_performance: { id: "CP2", dates: true, filters: ALL, lists: ["calls", "dispositions"] },
  call_log: { id: "CP3", dates: true, filters: ALL, lists: ["calls"] },
  calls_by_hour: { id: "CP4", dates: true, filters: ALL, lists: ["calls"] },
  disposition_summary: { id: "CP5", dates: true, filters: ["outcome", "source", "type"], lists: ["dispositions"] },
  disposition_log: { id: "CP6", dates: true, filters: ["outcome", "source", "type"], lists: ["dispositions"] },
  call_disposition_gaps: { id: "CP7", dates: true, filters: ["direction", "source", "type"], lists: ["calls", "dispositions"] },
  lead_coverage: { id: "CP8", dates: false, filters: LEAD_ONLY, lists: ["coverage"] },
  call_attempts: { id: "CP9", dates: true, filters: LEAD_ONLY, lists: ["attempts"] },
  callback_follow_up: { id: "CP10", dates: true, filters: ["outcome", "source", "type"], lists: ["callbacks"] },
  missed_calls: { id: "CP11", dates: true, filters: LEAD_ONLY, lists: ["missed"] },
  disposition_results: { id: "CP12", dates: true, filters: ["outcome", "source", "type"], lists: ["results"] },
} as const satisfies Record<string, CallReportDefinition>;

export type CallReportKey = keyof typeof CALL_REPORTS;
export const CALL_REPORT_KEYS = Object.keys(CALL_REPORTS) as CallReportKey[];

export function isCallReportKey(key: unknown): key is CallReportKey {
  return typeof key === "string" && Object.hasOwn(CALL_REPORTS, key);
}

export function callReportDefinition(key: CallReportKey): CallReportDefinition {
  return CALL_REPORTS[key];
}

/** What a list can be narrowed to. The server has the SQL for each (reports/calls/facts.ts). */
export const CALL_LIST_SHOWS = {
  calls: { label: "Calls", shows: { all: "All calls", made: "Calls made", received: "Calls received", connected: "Connected", good: "Good conversations", not_connected: "Not connected", without_disposition: "Connected, no disposition" } },
  dispositions: { label: "Dispositions", shows: { all: "All dispositions", linked: "With a call", unlinked: "Without a call", follow_up: "Follow-up set" } },
  callbacks: { label: "Follow-ups due", shows: { all: "All follow-ups", done: "Done", on_time: "Done on time", late: "Done late", missed: "Missed", upcoming: "Still to come" } },
  coverage: { label: "Leads", shows: { all: "All open leads", never_called: "Never called", never_connected: "Tried, never connected", not_followed_up: "Not followed up in time", callback_missed: "Promised callback missed" } },
  attempts: { label: "Leads", shows: { all: "All leads called", reached: "Reached", given_up: "Given up", trying: "Still trying" } },
  missed: { label: "Missed calls", shows: { all: "All missed calls", called_back: "Called back", got_through: "Rang again and got through", waiting: "Still waiting" } },
  results: { label: "Leads by outcome", shows: { all: "All leads", moved: "Moved forward later", won: "Won later", lost: "Lost later" } },
} as const satisfies Record<CallListName, { label: string; shows: Record<string, string> }>;
