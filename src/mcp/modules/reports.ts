import { z } from "zod";
import { getDashboardNumbers } from "@/lib/server/mcp/dashboards";
import { reportMenu, runInbuiltReport } from "@/lib/server/mcp/reports";
import { runSavedReport, savedReportMenu } from "@/lib/server/mcp/saved-reports";
import { compact, cut, pageInput, personId, plainId } from "@/mcp/inputs";
import { defineTool, type McpModule } from "@/mcp/types";

const day = (what: string) => z.iso.date().optional().describe(what);
const filters = {
  from: day("First day, for example 2026-12-01, in the workspace's time zone"),
  to: day("Last day, included"),
  owner: personId.optional(),
  team: plainId("A team's id").optional(),
};
const permission = { module: "reports", need: "read" } as const;
const MODULES = ["REPORTS"];
const MAX_SAVED = 200;

export const reportsModule: McpModule = {
  key: "reports",
  label: "Reports and dashboards",
  tools: [
    defineTool({
      name: "list_reports",
      title: "List reports",
      description: "The reports this account can open: the CRM's inbuilt reports with the filters each one takes, and the reports people built (saved). Run them with run_report and run_saved_report.",
      version: 1, level: "read", callers: ["PERSON", "AGENT"], permission, workspaceModules: MODULES,
      input: z.strictObject({}),
      async run({ reader }) {
        const saved = await savedReportMenu(reader);
        return {
          data: {
            inbuilt: reportMenu(reader),
            saved: saved.slice(0, MAX_SAVED).map((report) => compact({ ...report, description: cut(report.description, 300) })),
            ...(saved.length > MAX_SAVED ? { note: `Shows the newest ${MAX_SAVED} of ${saved.length} saved reports.` } : {}),
          },
          count: 0,
        };
      },
    }),
    defineTool({
      name: "run_report",
      title: "Run an inbuilt report",
      description: "The figures and tables of one inbuilt report, counted from the records this account can open. Long tables are cut, and the answer says so. A filter the report doesn't use is named in the notes. The call and disposition reports can also list their records, 50 to a page.",
      version: 1, level: "read", callers: ["PERSON", "AGENT"], permission, workspaceModules: MODULES,
      choices: ["report", "choice", "every", "records"],
      input: z.strictObject({
        report: z.string().regex(/^[a-z][a-z0-9_]{1,80}$/).describe("The report's key, from list_reports"),
        ...filters,
        choice: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).optional().describe("The report's own choice, as list_reports describes it"),
        every: z.enum(["day", "week", "month"]).optional().describe("Only for reports that list_reports shows with every"),
        records: z.string().regex(/^[a-z_]{1,40}:[a-z_]{1,40}$/).optional().describe('Only for reports with hasRecords: the list and what of it, for example "calls:connected" or "missed:waiting"'),
        page: pageInput.page.describe("Page of the records"),
      }),
      async run({ caller, reader }, input) {
        const { data, count, isRecords } = await runInbuiltReport(caller, reader, input);
        return { data: compact(data), count, ...(isRecords ? { recordType: "MIXED" } : {}) };
      },
    }),
    defineTool({
      name: "run_saved_report",
      title: "Run a saved report",
      description: "A report somebody saved in the CRM, counted from the records this account can open. One from the report builder gives rows, each ending with its record as an id for get_lead or get_opportunity. One made with save_report gives its figures and tables, opens on its own dates unless you give others, and comes with its design when the person may change it.",
      version: 1, level: "read", callers: ["PERSON", "AGENT"], permission, workspaceModules: MODULES,
      input: z.strictObject({ id: plainId("The saved report's id, from list_reports"), page: pageInput.page, limit: z.int().min(1).max(100).default(50).describe("Rows per page, up to 100"), ...filters }),
      async run({ caller, reader }, { id, page, limit, owner, ...chosen }) {
        const { data, ids, count } = await runSavedReport(caller, reader, id, page, limit, { ...chosen, owner });
        return { data, recordType: "MIXED", recordIds: [...new Set(ids)], count };
      },
    }),
    defineTool({
      name: "get_dashboard_numbers",
      title: "Read a dashboard",
      description: "The numbers on one of the signed-in person's dashboards, widget by widget, with the list of dashboards. Without an id, their first dashboard. No filter is applied unless you give one.",
      version: 1, level: "read", callers: ["PERSON"], permission: { module: "dashboard", need: "read" },
      input: z.strictObject({ dashboard: plainId("A dashboard's id from this tool's own list").optional(), ...filters }),
      async run({ caller, reader }, input) {
        const { data, count } = await getDashboardNumbers(caller, reader, input);
        return { data, count, ...(count ? { recordType: "MIXED" } : {}) };
      },
    }),
  ],
  prompts: [
    {
      name: "team_review", title: "Review of the team's work", description: "How the team did in a period, from the CRM's own reports.",
      callers: ["PERSON", "AGENT"], tools: ["list_reports", "run_report"],
      inputs: [{ name: "period", description: "For example: this week, last month. This week if left out", required: false }],
      text: ({ period }) => `Review the team's work for this period: ${period || "this week"}. See what list_reports offers, then run the reports about activities, calls and the pipeline that this account can open. Show the main figures in one small table, name the three things that stand out, and suggest what to look at. Use only the reports' figures, and say which report each one comes from.`,
    },
  ],
};
