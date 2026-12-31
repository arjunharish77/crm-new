import type { McpModule, McpPrompt, McpTool } from "@/mcp/types";
import { startModule } from "@/mcp/modules/start";
import { adminQuestionsModule } from "@/mcp/modules/admin-questions";
import { applicationsModule } from "@/mcp/modules/applications";
import { callsModule } from "@/mcp/modules/calls";
import { firstCallsModule } from "@/mcp/modules/first-calls";
import { casesModule } from "@/mcp/modules/cases";
import { changesModule } from "@/mcp/modules/changes";
import { cleanupModule } from "@/mcp/modules/cleanup";
import { dayModule } from "@/mcp/modules/day";
import { guidesModule } from "@/mcp/modules/guides";
import { draftsModule } from "@/mcp/modules/drafts";
import { messagesModule } from "@/mcp/modules/messages";
import { recordsModule } from "@/mcp/modules/records";
import { referenceModule } from "@/mcp/modules/reference";
import { reportDesignModule } from "@/mcp/modules/report-design";
import { reportsModule } from "@/mcp/modules/reports";
import { requestsModule } from "@/mcp/modules/requests";
import { searchModule } from "@/mcp/modules/search";
import { viewsModule } from "@/mcp/modules/views";
import { targetsModule } from "@/mcp/modules/targets";
import { marketingModule } from "@/mcp/modules/marketing";
import { briefModule } from "@/mcp/modules/brief";
import { courseAdviceModule } from "@/mcp/modules/course-advice";
import { importsModule } from "@/mcp/modules/imports";
import { automationDraftsModule } from "@/mcp/modules/automation-drafts";
import { portalsModule } from "@/mcp/modules/portals";
import { setupCheckModule } from "@/mcp/modules/setup-check";

/** Every module that offers tools to AI apps. A new one is one line here (and its tests). */
export const MCP_MODULES: readonly McpModule[] = [
  startModule, searchModule, recordsModule, messagesModule, callsModule, firstCallsModule, viewsModule, dayModule, reportsModule, reportDesignModule, referenceModule, changesModule, requestsModule, applicationsModule, casesModule, adminQuestionsModule, guidesModule, draftsModule, cleanupModule,
  targetsModule, marketingModule, briefModule, courseAdviceModule, importsModule, automationDraftsModule, setupCheckModule, portalsModule,
];

export const MCP_TOOLS: readonly McpTool[] = MCP_MODULES.flatMap((entry) => entry.tools);

export const MCP_PROMPTS: readonly McpPrompt[] = MCP_MODULES.flatMap((entry) => entry.prompts ?? []);

const byName = new Map(MCP_TOOLS.map((tool) => [tool.name, tool]));

export function findTool(name: string) {
  return byName.get(name) ?? null;
}
