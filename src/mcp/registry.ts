import type { McpModule, McpPrompt, McpTool } from "@/mcp/types";
import { startModule } from "@/mcp/modules/start";
import { callsModule } from "@/mcp/modules/calls";
import { changesModule } from "@/mcp/modules/changes";
import { dayModule } from "@/mcp/modules/day";
import { messagesModule } from "@/mcp/modules/messages";
import { recordsModule } from "@/mcp/modules/records";
import { referenceModule } from "@/mcp/modules/reference";
import { reportsModule } from "@/mcp/modules/reports";
import { requestsModule } from "@/mcp/modules/requests";
import { searchModule } from "@/mcp/modules/search";
import { viewsModule } from "@/mcp/modules/views";

/** Every module that offers tools to AI apps. A new one is one line here (and its tests). */
export const MCP_MODULES: readonly McpModule[] = [
  startModule, searchModule, recordsModule, messagesModule, callsModule, viewsModule, dayModule, reportsModule, referenceModule, changesModule, requestsModule,
];

export const MCP_TOOLS: readonly McpTool[] = MCP_MODULES.flatMap((entry) => entry.tools);

export const MCP_PROMPTS: readonly McpPrompt[] = MCP_MODULES.flatMap((entry) => entry.prompts ?? []);

const byName = new Map(MCP_TOOLS.map((tool) => [tool.name, tool]));

export function findTool(name: string) {
  return byName.get(name) ?? null;
}
