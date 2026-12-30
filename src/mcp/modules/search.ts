import { z } from "zod";
import { searchTenantData } from "@/lib/server/crm";
import { hideForCaller } from "@/lib/server/mcp/hide";
import { findLeadsByWholeContact } from "@/lib/server/mcp/find-by-contact";
import { getLeadForTenant, getOpportunityForTenant } from "@/lib/server/crm";
import { getTaskForTenant } from "@/lib/server/tasks";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { canUseApplications } from "@/lib/application-access";
import { canUseModule } from "@/lib/module-access";
import { withOpenLinks, withOpenTaskLinks } from "@/lib/server/mcp/open-links";
import { messageTextHeldBack, withoutCustomerLinks } from "@/lib/server/mcp/messages";
import { shorten } from "@/mcp/inputs";
import { activityLink, recordLink, type LinkedRecord } from "@/mcp/links";
import { openApplication } from "@/mcp/modules/applications";
import { openCase } from "@/mcp/modules/cases";
import { leadShape, opportunityShape, taskShape } from "@/mcp/shapes";
import { defineTool, type McpModule } from "@/mcp/types";

type Result = { id: string; type: LinkedRecord | "activity"; title: string; detail: string | null; url: string | null };

const short = (text: string | null | undefined) => (text ? shorten(text.replace(/\s+/g, " ").trim(), 200) : null);

export const searchModule: McpModule = {
  key: "search",
  label: "Search",
  tools: [
    defineTool({
      name: "search",
      title: "Search the CRM",
      description: "Finds leads, opportunities, activities, tasks, cases and applications by a name, a word, a record number, or a complete phone number or email address. Up to 8 of each. Open one with its own tool or with fetch; activities open in the CRM by their link.",
      version: 1,
      level: "read",
      callers: ["PERSON", "AGENT"],
      permission: { none: "Each part follows the same rules as the CRM's own search: the role's modules, record access and hidden fields." },
      input: z.strictObject({ query: z.string().trim().min(2).max(200).describe("What to look for") }),
      async run({ caller, reader }, { query }) {
        const [found, byContact] = await Promise.all([
          searchTenantData(reader as any, query),
          caller.showContacts ? Promise.resolve([]) : findLeadsByWholeContact(caller.user, query),
        ]);
        const results: Result[] = [];
        const ids: string[] = [];
        const add = (type: Result["type"], id: string, title: string | null | undefined, detail?: string | null, url: string | null = type === "activity" ? null : recordLink(type, id)) => {
          if (ids.includes(id)) return;
          ids.push(id);
          // "lead:<id>": every tool takes it, and "fetch" knows from it what to open.
          results.push({ id: `${type}:${id}`, type, title: short(title) ?? "(no title)", detail: short(detail), url });
        };
        // Partners are left out: they aren't part of the first version.
        byContact.forEach((lead) => add("lead", lead.id, lead.name));
        found.leads.forEach((lead) => add("lead", lead.id, lead.name, lead.company));
        found.opportunities.forEach((row) => add("opportunity", row.id, row.title, row.leadName));
        // The text of sent messages is in the notes. Held back, it isn't searched either: a match would confirm a hidden value.
        if (!messageTextHeldBack(reader)) found.activities.forEach((row) => add("activity", row.id, "Activity", withoutCustomerLinks(row.notes ?? ""), activityLink(row)));
        found.tasks.forEach((row) => add("task", row.id, row.title));
        // An agent finds only the kinds of record it was given a tool for (fetch asks the same).
        const has = (...tools: string[]) => !caller.tools || tools.some((tool) => caller.tools!.includes(tool));
        if (has("get_case", "list_cases")) found.cases.forEach((row) => add("case", row.id, `#${row.number} ${row.title}`, row.name));
        if (has("get_application", "list_applications")) found.applications.forEach((row) => add("application", row.id, row.number, [row.name, row.program].filter(Boolean).join(", ")));
        return { data: { results }, recordType: "MIXED", recordIds: ids };
      },
    }),
    // Some AI apps (ChatGPT's research mode) work only with a pair of tools named "search" and "fetch".
    defineTool({
      name: "fetch",
      title: "Open a search result",
      description: "Opens a lead, opportunity, task, case or application by the id that search gave (for example lead:…).",
      version: 1,
      level: "read",
      callers: ["PERSON", "AGENT"],
      permission: { none: "Checked for the kind of record that is opened." },
      input: z.strictObject({ id: z.string().regex(/^(?:lead|opportunity|task|case|application):[A-Za-z0-9_-]{1,64}$/).describe("An id from search") }),
      async run({ caller, reader }, { id }) {
        const [type, recordId] = id.split(":") as ["lead" | "opportunity" | "task" | "case" | "application", string];
        const user = reader as any;
        // What the case and application tools ask before they open one: the module, and for an agent the ticked tool.
        const mayOpen = async (tool: string, workspaceModule: string) => (caller.tools?.includes(tool) ?? true) && isModuleEnabledForTenant(reader.tenantId, workspaceModule);
        const opened = {
          lead: async () => {
            const row = canUseModule(user, "leads", "read") ? await getLeadForTenant(user, recordId) : null;
            return row && { title: row.name, record: leadShape(caller, row) };
          },
          opportunity: async () => {
            await assertFeatureEnabled(reader.tenantId, "opportunityEnabled");
            const row = canUseModule(user, "opportunities", "read") ? await getOpportunityForTenant(user, recordId) : null;
            return row && { title: row.title, record: opportunityShape(caller, (await withOpenLinks(reader, [row as any]))[0]) };
          },
          task: async () => {
            const row = canUseModule(user, "tasks", "read") ? await getTaskForTenant(user, recordId) : null;
            return row && { title: row.title, record: taskShape(await withOpenTaskLinks(reader, row as any), true) };
          },
          case: async () => ((await mayOpen("get_case", "SERVICE_DESK")) ? openCase(reader, recordId) : null),
          application: async () => (canUseApplications(user, "read") && (await mayOpen("get_application", "PRODUCT_CATALOG")) ? openApplication({ caller, reader }, recordId) : null),
        };
        const found = await opened[type]();
        if (!found) throw new Error("RECORD_NOT_FOUND");
        return {
          // Hidden here as well as in the last step: inside `text` a phone's own field name is no longer seen.
          data: { id, title: short(found.title) ?? "(no title)", text: JSON.stringify(hideForCaller(caller, found.record)), url: recordLink(type, recordId), metadata: { type } },
          recordType: type.toUpperCase(), recordIds: [recordId],
        };
      },
    }),
  ],
};
