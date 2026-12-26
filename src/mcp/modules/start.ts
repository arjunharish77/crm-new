import { z } from "zod";
import { effectiveModuleLevels } from "@/lib/module-access";
import { recordAccessLevel } from "@/lib/server/record-scope";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { mcpUseToday } from "@/lib/server/mcp/limits";
import { defineTool, type McpModule } from "@/mcp/types";

const AGENT_RECORDS = { OWN: "the records of one person", TEAM: "the records of one team", ALL: "all records of the workspace" } as const;
const RECORDS = { OWN: "their own records", TEAM: "their team's records", ALL: "all records of the workspace" } as const;

export const startModule: McpModule = {
  key: "start",
  label: "Start",
  tools: [
    defineTool({
      name: "who_am_i",
      title: "Who am I and what may I do",
      description: "The signed-in account, the workspace, today's date there, whether changes are allowed from this app, whether phone numbers and email addresses are shown, and what is left of today's limits. Call this first.",
      version: 1,
      level: "read",
      callers: ["PERSON", "AGENT"],
      permission: { none: "Only the caller's own account." },
      input: z.strictObject({}),
      async run({ caller, reader }) {
        const timeZone = await getTenantTimeZone(caller.tenantId);
        const used = await mcpUseToday(caller);
        return {
          count: 0,
          data: {
            kind: caller.kind === "PERSON" ? "person" : "automated agent",
            name: caller.kind === "PERSON" ? reader.name ?? null : caller.appName,
            userId: caller.kind === "PERSON" ? reader.id : null,
            workspace: reader.tenantName ?? null,
            role: caller.kind === "PERSON" ? reader.role?.name ?? null : null,
            isWorkspaceAdmin: caller.kind === "PERSON" && !!reader.isTenantAdmin,
            sees: (caller.kind === "AGENT" ? AGENT_RECORDS : RECORDS)[reader.isTenantAdmin ? "ALL" : recordAccessLevel(reader as any)],
            // Whose they are: tasks it creates without an owner go to this person.
            ...(caller.kind === "AGENT" ? { worksFor: { id: reader.id, name: reader.name ?? null } } : {}),
            // Only what is limited; a part that isn't listed is allowed.
            roleLevels: reader.isTenantAdmin ? {} : effectiveModuleLevels(reader as any),
            changesAllowed: caller.canChange,
            contactDetails: caller.showContacts ? "shown" : "hidden",
            today: new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date()),
            timeZone,
            limits: {
              requestsPerMinute: caller.limits.requestsPerMinute,
              recordsLeftToday: Math.max(0, caller.limits.recordsPerDay - used.recordsRead),
              changesLeftToday: caller.canChange ? Math.max(0, caller.limits.changesPerDay - used.changes) : 0,
            },
          },
        };
      },
    }),
  ],
};
