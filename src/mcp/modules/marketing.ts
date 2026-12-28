import { z } from "zod";
import { marketingResults, mayUseMarketingResults } from "@/lib/server/mcp/marketing";
import { personId, plainId } from "@/mcp/inputs";
import { defineTool, type McpModule } from "@/mcp/types";

export const marketingModule: McpModule = {
  key: "marketing",
  label: "Marketing results",
  tools: [
    defineTool({
      name: "marketing_results",
      title: "What brought admissions",
      description: "Which lead source, campaign or email template brought the most admissions (opportunities won) in a period, most first, with how the credit is given. The last 3 months if no dates are given. By source and campaign the figures are the CRM's own reports; by email template it counts who got an email from the template before the opportunity closed. Always repeat how the credit is given: being reached is not proof. For spend, cost per lead, clicks or journeys use list_reports and run_report.",
      version: 1, level: "read", callers: ["PERSON", "AGENT"], workspaceModules: ["REPORTS"],
      // The same people as the reports behind it: managers, people who see all records, and admins.
      permission: { allowed: mayUseMarketingResults },
      choices: ["by"],
      input: z.strictObject({
        by: z.enum(["source", "campaign", "template"]).describe("template: email templates"),
        from: z.iso.date().optional().describe("First day, for example 2026-10-01, in the workspace's time zone"),
        to: z.iso.date().optional().describe("Last day, included. Today if left out"),
        owner: personId.optional(), team: plainId("Only this team's records, by an id from list_teams").optional(),
        limit: z.int().min(1).max(50).default(15).describe("How many to show"),
      }),
      run: ({ caller, reader }, input) => marketingResults(caller, reader, input),
    }),
  ],
};
