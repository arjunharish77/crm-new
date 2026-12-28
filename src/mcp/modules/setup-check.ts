import { z } from "zod";
import { checkSetup, SETUP_PARTS } from "@/lib/server/mcp/setup-check";
import { defineTool, type McpModule } from "@/mcp/types";

export const setupCheckModule: McpModule = {
  key: "setup-check",
  label: "Set-up check",
  tools: [
    defineTool({
      name: "check_setup",
      title: "Check the CRM's set-up",
      description: "For workspace admins: what needs cleaning up or finishing in the CRM itself. Custom fields nobody uses, automations that fail, journeys that are stuck, connections and email senders with problems, and set-up that isn't finished. Each finding says what, why it matters and where to fix it. It changes nothing. A part that couldn't be checked is named: say so. For duplicate or incomplete records use the clean-up tools, and for how well leads are kept the report data_quality.",
      version: 1, level: "read", callers: ["PERSON"], adminOnly: true, permission: { none: "Workspace admins only." },
      choices: ["parts"],
      input: z.strictObject({ parts: z.array(z.enum(SETUP_PARTS)).min(1).max(SETUP_PARTS.length).optional().describe("Only these parts. All if left out") }),
      run: ({ reader }, { parts }) => checkSetup(reader, parts),
    }),
  ],
};
