import { randomUUID } from "crypto";
import { canUseApplications } from "@/lib/application-access";
import { withAiOrigin, type AiOrigin } from "@/lib/server/ai-origin";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { canUseModule } from "@/lib/module-access";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { reportError } from "@/lib/server/error-reporting";
import { getEffectiveModuleStates } from "@/lib/server/module-entitlements";
import { logMcpActivity, type McpLevel, type McpOutcome } from "@/lib/server/mcp/activity";
import type { McpCaller } from "@/lib/server/mcp/access";
import { assertNoHiddenMarkers } from "@/lib/server/mcp/change-checks";
import { explain } from "@/lib/server/mcp/explain";
import { hideForCaller, readerOf } from "@/lib/server/mcp/hide";
import { takeMcpChange, takeMcpRecords } from "@/lib/server/mcp/limits";
import { offeredWorkspacePrompts } from "@/lib/server/mcp/prompts";
import { createRequest, heldContactOf } from "@/lib/server/mcp/request-store";
import { meansCaller } from "@/mcp/inputs";
import { findTool, MCP_PROMPTS, MCP_TOOLS } from "@/mcp/registry";
import type { McpTool, ToolAnswer, ToolContext } from "@/mcp/types";

// The one way a tool runs. What a tool itself has to get right is only its own CRM call; who may use it,
// limits, hiding and the log are here, in this order.

/** About 25,000 words: what AI apps still accept as one answer. */
export const MAX_ANSWER_CHARACTERS = 100_000;
export const LEVELS: Record<McpTool["level"], McpLevel> = { read: "READ", everyday: "EVERYDAY", sensitive: "SENSITIVE" };

export type ToolResult = { ok: boolean; text: string };

export const within = <T>(caller: McpCaller, run: () => Promise<T>) =>
  runWithTenantContext({ tenantId: caller.tenantId, userId: caller.user.id, roleId: caller.user.roleId ?? null }, run);

/** One tool call is one change: what it sets off, now or later, is known by this. */
const originOf = (caller: McpCaller): AiOrigin => ({
  ref: randomUUID(), kind: caller.kind === "AGENT" ? "AI_AGENT" : "AI_APP", id: caller.agentId ?? caller.appId, label: caller.appName, userId: caller.user.id, agentId: caller.agentId, connectionId: caller.connectionId,
});

/** May this caller use this tool? The tool list and every call ask the same question. */
export function mayUseTool(caller: McpCaller, tool: McpTool, isModuleOn: (key: string) => boolean) {
  if (!tool.callers.includes(caller.kind)) return false;
  // An agent starts from nothing (decision 7). "null" can only mean a person.
  if (caller.kind === "AGENT" && !caller.tools?.includes(tool.name)) return false;
  if (tool.adminOnly && (caller.kind !== "PERSON" || !caller.user.isTenantAdmin)) return false;
  if (tool.level !== "read" && !caller.canChange) return false;
  if (!(tool.workspaceModules ?? []).every(isModuleOn)) return false;
  if ("applications" in tool.permission) return canUseApplications(caller.user as any, "read") && canUseApplications(caller.user as any, tool.permission.applications);
  if ("allowed" in tool.permission) return tool.permission.allowed(caller.user);
  return "none" in tool.permission || canUseModule(caller.user as any, tool.permission.module, tool.permission.need);
}

export async function moduleTest(caller: McpCaller) {
  const { states } = await getEffectiveModuleStates(caller.tenantId);
  // A key the catalogue doesn't know is off: a spelling mistake must not open a tool.
  return (key: string) => states[key] === true;
}

/** The tools this caller sees, always in the same order. */
export async function toolsFor(caller: McpCaller, tools: readonly McpTool[] = MCP_TOOLS) {
  return within(caller, async () => {
    const isModuleOn = await moduleTest(caller);
    return tools.filter((tool) => mayUseTool(caller, tool, isModuleOn));
  });
}

/** The guided prompts whose tools this caller all has, and for a person the ones their workspace wrote. */
export async function promptsFor(caller: McpCaller) {
  const names = new Set((await toolsFor(caller)).map((tool) => tool.name));
  const own = caller.kind === "PERSON" ? await within(caller, () => offeredWorkspacePrompts(caller.tenantId)) : [];
  return [...MCP_PROMPTS, ...own].filter((prompt) => prompt.callers.includes(caller.kind) && prompt.tools.every((name) => names.has(name)));
}

const MAX_PROMPT_INPUT = 500;

/** The text of one prompt, or null: not there, not for this caller, or an input is missing or wrong. */
export async function promptText(caller: McpCaller, name: string, args: Record<string, unknown> = {}) {
  const prompt = (await promptsFor(caller)).find((entry) => entry.name === name);
  if (!prompt) return null;
  const inputs = prompt.inputs ?? [];
  const given: Record<string, string> = {};
  for (const [key, value] of Object.entries(args)) {
    if (!inputs.some((input) => input.name === key) || typeof value !== "string" || value.length > MAX_PROMPT_INPUT) return null;
    given[key] = value.replace(/\s+/g, " ").trim();
  }
  if (inputs.some((input) => input.required && !given[input.name])) return null;
  return { description: prompt.description, text: prompt.text(given) };
}

export async function runTool(caller: McpCaller, name: string, args: unknown, find: (name: string) => McpTool | null = findTool): Promise<ToolResult> {
  return within(caller, async () => {
    const tool = find(name);
    // The same words for a tool that doesn't exist and one this caller may not use.
    if (!tool || !mayUseTool(caller, tool, await moduleTest(caller))) {
      await logMcpActivity(caller, { tool: tool ? tool.name : "(unknown tool)", level: tool ? LEVELS[tool.level] : "READ", outcome: "REFUSED" });
      return { ok: false, text: "This tool isn't available to this account." };
    }
    const asked = args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {};
    const log = (outcome: McpOutcome, answer?: ToolAnswer) => logMcpActivity(caller, {
      tool: tool.name, level: LEVELS[tool.level], outcome, asked, choices: tool.choices,
      recordType: answer?.recordType, recordIds: answer?.recordIds, recordCount: answer ? answer.count ?? answer.recordIds?.length ?? 0 : 0,
    });
    const fail = async (outcome: McpOutcome, text: string): Promise<ToolResult> => {
      await log(outcome);
      return { ok: false, text: hideForCaller(caller, text) };
    };

    const input = tool.input.safeParse(args ?? {});
    if (!input.success) {
      // Which input is wrong, never what was sent in it.
      const where = [...new Set(input.error.issues.map((issue) => (issue.code === "unrecognized_keys" ? "an unknown input" : issue.path.join(".") || "the input")))].slice(0, 5);
      return fail("INVALID", `Check ${where.join(", ")}: see the tool's description for what it accepts.`);
    }

    if (caller.kind === "AGENT" && meansCaller(tool.input, input.data)) return fail("INVALID", "An agent has no records of its own, so \"me\" can't be used. Give a user's id from list_users.");

    let giveBack: (() => Promise<void>) | null = null;
    try {
      if (tool.level !== "read") assertNoHiddenMarkers(input.data);
      if (tool.level === "everyday") giveBack = await takeMcpChange(caller);
      const context: ToolContext = {
        caller, reader: readerOf(caller), writer: caller.user,
        ask: async (prepared) => {
          const { requestId, expiresAt, confirmIn } = (await createRequest(caller, tool, prepared)).data as { requestId: string; expiresAt: string; confirmIn: string };
          return { requestId, expiresAt, confirmIn };
        },
      };
      // A sensitive tool only prepares here. There is no way from an AI app to its Confirm.
      const origin = originOf(caller);
      const answer = await withAiOrigin(origin, async () => (tool.level === "sensitive" ? createRequest(caller, tool, await tool.request.prepare(context, input.data)) : tool.run(context, input.data)));
      // Messages and calls it would have set off wait for a person: the AI says so instead of "done".
      const held = tool.level === "everyday" ? await heldContactOf(caller.tenantId, origin.ref) : null;
      if (held && answer.data && typeof answer.data === "object") answer.data = { ...answer.data, contactWaiting: held };
      giveBack = null; // Done: from here on the change counts, whatever happens to the answer.
      if (tool.level === "read") await takeMcpRecords(caller, answer.count ?? answer.recordIds?.length ?? 0);
      const text = JSON.stringify(hideForCaller(caller, answer.data));
      if (text.length > MAX_ANSWER_CHARACTERS) return fail("INVALID", "The answer is too long. Ask for fewer records or a shorter period.");
      // Logged before it is given: an answer without a line in the log can't happen.
      await log("OK", answer);
      return { ok: true, text };
    } catch (error) {
      await giveBack?.().catch(() => undefined);
      const known = explain(error);
      if (known) return fail(known.outcome, known.text);
      const reference = randomUUID().slice(0, 8);
      logEvent("error", "MCP tool failed", { tool: tool.name, reference, ...errorDetail(error) });
      reportError(error, { tool: tool.name, reference } as any);
      return fail("ERROR", `The CRM couldn't do this. Reference: ${reference}.`);
    }
  });
}
