import { z } from "zod";
import { DESIGN_RECORDS } from "@/lib/designed-report";
import { addToDashboard, changeDesign, describeFields, designInput, emailToMe, saveDesign, savedReportUrl, tryDesign, WEEKDAYS } from "@/lib/server/mcp/designed-reports";
import { personId, plainId } from "@/mcp/inputs";
import { defineTool, ToolError, type McpModule } from "@/mcp/types";

// Reports an AI app designs. It describes what to show; the CRM checks it, works it out for each person who
// opens it and draws it like its own reports. Nothing here deletes a report or shares one.

const day = (what: string) => z.iso.date().optional().describe(what);
const chosen = { from: day("First day, for example 2026-12-01; without dates, the design's own period"), to: day("Last day, included"), owner: personId.optional(), team: plainId("A team's id").optional() };
const read = { module: "reports", need: "read" } as const;
const write = { module: "reports", need: "write" } as const;
const MODULES = ["REPORTS"];
const name = z.string().trim().min(2).max(120);
const description = z.string().trim().max(300);
const sameDesign = z.record(z.string(), z.unknown()).describe("The whole design, as try_report takes it");

export const reportDesignModule: McpModule = {
  key: "report-design",
  label: "Making reports",
  tools: [
    defineTool({
      name: "describe_report_fields",
      title: "Fields for a new report",
      description: "The fields of one kind of record that a report may use, with what each can be compared with and the values it can have. Read this before you design a report with try_report.",
      version: 1, level: "read", callers: ["PERSON"], permission: read, workspaceModules: MODULES, choices: ["records"],
      input: z.strictObject({ records: z.enum(DESIGN_RECORDS) }),
      run: async (context, { records }) => ({ data: await describeFields(context, records), count: 0 }),
    }),
    defineTool({
      name: "try_report",
      title: "Try a report design",
      description: "Works a report design out and answers with its figures and tables, without saving anything. If something in it isn't understood, the answer says what and where. The CRM draws figures, charts, tables and lists in its own style and opens the records behind each number. Partner, commission and payout figures aren't available.",
      version: 1, level: "read", callers: ["PERSON"], permission: read, workspaceModules: MODULES,
      input: z.strictObject({ design: designInput(), ...chosen }),
      async run(context, { design, ...choices }) {
        return tryDesign(context, design, choices);
      },
    }),
    defineTool({
      name: "save_report",
      title: "Save a report in the CRM",
      description: "Saves a design under Reports, where it is worked out again each time it is opened, for the person who opens it. Try it with try_report first. Only its maker (and admins) can see it until it is shared in the CRM.",
      version: 1, level: "everyday", callers: ["PERSON"], permission: write, workspaceModules: MODULES,
      input: z.strictObject({ name, description: description.optional().describe("One line about what it is for"), design: sameDesign }),
      async run(context, input) {
        const saved = await saveDesign(context, input);
        return { data: { done: "Saved", report: { ...saved, url: savedReportUrl(saved.id) }, note: "Only its maker and admins can see it. Sharing it is done on its page, under Name and sharing." }, recordType: "REPORT", recordIds: [saved.id], count: 0 };
      },
    }),
    defineTool({
      name: "change_report",
      title: "Change a saved report",
      description: "Changes a report made with save_report: its name, its description, or everything it shows. Take the design from run_saved_report, change it and send all of it. The version before stays in the report's version history.",
      version: 1, level: "everyday", overwrites: true, callers: ["PERSON"], permission: write, workspaceModules: MODULES,
      input: z.strictObject({ id: plainId("The saved report's id, from list_reports"), name: name.optional(), description: description.optional(), design: sameDesign.optional() }),
      async run(context, input) {
        if (input.name === undefined && input.description === undefined && input.design === undefined) throw new ToolError("Give a new name, description or design.");
        const saved = await changeDesign(context, input);
        return { data: { done: "Changed", report: { id: saved.id, name: saved.name, url: savedReportUrl(saved.id) }, ...(saved.shared ? { note: "This report is shared: everyone in the workspace sees the change." } : {}) }, recordType: "REPORT", recordIds: [saved.id], count: 0 };
      },
    }),
    defineTool({
      name: "add_report_to_dashboard",
      title: "Put part of a report on the dashboard",
      description: "Adds one figure, chart, table or list of a report made with save_report to the signed-in person's own dashboard. Only they see it there.",
      version: 1, level: "everyday", callers: ["PERSON"], permission: { module: "dashboard", need: "write" }, workspaceModules: MODULES,
      input: z.strictObject({ report: plainId("The saved report's id, from list_reports"), part: z.string().trim().min(1).max(80).describe("The part's name, as the report shows it"), dashboard: plainId("A dashboard's id, from get_dashboard_numbers; without it, their first").optional() }),
      async run(context, input) {
        const added = await addToDashboard(context, input);
        return { data: { done: `Added "${added.part}" to the dashboard "${added.dashboard}"` }, recordType: "REPORT", recordIds: [input.report], count: 0 };
      },
    }),
    defineTool({
      name: "schedule_report_to_me",
      title: "Email a report to me regularly",
      description: "Emails an inbuilt or saved report to the signed-in person's own address every day, week or month: a link, or a file. It can't be sent to anybody else from here. They can stop it in the CRM under Reports, Schedules.",
      version: 1, level: "everyday", callers: ["PERSON"], permission: write, workspaceModules: MODULES, choices: ["every", "weekday", "as"],
      input: z.strictObject({
        report: z.string().regex(/^[A-Za-z0-9_-]{2,80}$/).describe("The report's key or id, from list_reports"),
        every: z.enum(["DAY", "WEEK", "MONTH"]),
        weekday: z.enum(WEEKDAYS).optional().describe("For WEEK; Monday if left out"),
        dayOfMonth: z.int().min(1).max(28).optional().describe("For MONTH; the 1st if left out"),
        as: z.enum(["LINK", "XLSX", "PDF", "CSV"]).default("LINK"),
      }),
      async run(context, input) {
        const { name: report, id } = await emailToMe(context, input);
        return { data: { done: `"${report}" will be emailed to the signed-in person`, every: input.every, as: input.as }, recordType: "REPORT", ...(id ? { recordIds: [id] } : {}), count: 0 };
      },
    }),
  ],
  prompts: [
    {
      name: "new_report", title: "Make a report", description: "Design a report with the CRM's own figures, look at it together, then save it in the CRM.",
      callers: ["PERSON"], tools: ["describe_report_fields", "try_report", "save_report"],
      inputs: [{ name: "about", description: "What the report should show, for example: open deals nobody touched for two weeks", required: true }],
      text: ({ about }) => `Make a CRM report about this: ${about}. First read describe_report_fields for the records it needs. Design a few headline figures, one or two charts, a table by person or stage, and a list of the records to act on. Use moving conditions such as "not in the last 14 days", so that it stays right each time it is opened. Work it out with try_report, correct what the answer says is wrong, and show me the result with the conditions in plain words. Save it with save_report only after I agree and have given it a name.`,
    },
  ],
};
