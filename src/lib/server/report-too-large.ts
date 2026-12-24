// The most records of one kind a report may hold in memory. The web server has 1.5 GB for everyone,
// and a report over 500,000 leads needed 1 GB of it (measured 23 Dec 2026), so past this a report
// asks for a shorter period instead of slowing or stopping the CRM for the whole workspace.
export const REPORT_ROW_LIMIT = 300_000;

export class ReportTooLargeError extends Error {
  constructor(limit = REPORT_ROW_LIMIT) {
    super(`This report would have to go through more than ${limit.toLocaleString("en-US")} records. Choose a shorter period, a person or a team.`);
    this.name = "ReportTooLargeError";
  }
}
