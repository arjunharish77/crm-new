import { z } from "zod";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { duplicatesUrl, MOST_MATCHES, readDuplicates, readIncompleteLeads } from "@/lib/server/mcp/cleanup";
import { isAdmin } from "@/lib/server/mcp/drafts";
import { compact, pageInput, pageOf } from "@/mcp/inputs";
import { recordLink } from "@/mcp/links";
import { defineTool, type McpModule } from "@/mcp/types";

// Finding what needs tidying up. The AI app only points at it: merging is done by a person in the CRM.

const isEmpty = (value: unknown) => value === null || value === undefined || value === "" || (Array.isArray(value) && !value.length);

export const cleanupModule: McpModule = {
  key: "cleanup",
  label: "Data clean-up",
  tools: [
    defineTool({
      name: "list_likely_duplicates",
      title: "List likely duplicates",
      description: "Leads or opportunities the CRM's duplicate scan put up as probably the same, newest first, with why. For workspace admins. It reads what was found before and starts no scan. Merging is done by a person in the CRM: give them the link.",
      version: 1, level: "read", callers: ["PERSON"], permission: { allowed: isAdmin }, workspaceModules: ["DATA_PLATFORM"], choices: ["records"],
      input: z.strictObject({ records: z.enum(["LEADS", "OPPORTUNITIES"]).default("LEADS"), ...pageInput }),
      async run({ reader }, input) {
        const type = input.records === "LEADS" ? "LEAD" as const : "OPPORTUNITY" as const;
        if (type === "OPPORTUNITY") await assertFeatureEnabled(reader.tenantId, "opportunityEnabled");
        const { duplicates, complete } = await readDuplicates(reader, type);
        const shown = duplicates.slice((input.page - 1) * input.limit, input.page * input.limit);
        const link = type === "LEAD" ? "lead" as const : "opportunity" as const;
        return {
          data: {
            ...pageOf({ total: duplicates.length, page: input.page, last_page: Math.max(1, Math.ceil(duplicates.length / input.limit)) }),
            duplicates: shown.map((match) => ({ reason: match.reason, foundAt: match.foundAt, records: match.records.map((record) => compact({ ...record, url: recordLink(link, record.id) })) })),
            mergeHere: duplicatesUrl(),
            note: `${duplicates.length ? `The newest of these was found on ${new Date(duplicates[0].foundAt).toISOString().slice(0, 10)}.` : "No duplicates are waiting for review."} The CRM doesn't record when it last looked; an admin can scan again on that page.${complete ? "" : ` Only the newest ${MOST_MATCHES} are listed.`}`,
          },
          recordType: type, recordIds: [...new Set(shown.flatMap((match) => match.records.map((record) => record.id)))],
        };
      },
    }),
    defineTool({
      name: "find_incomplete_leads",
      title: "Find incomplete leads",
      description: "How many of the leads this person can see have an empty source, owner, company, contact or custom field. Give fields to also list the leads where any of those is empty, newest first. Fields hidden from the account are left out.",
      version: 1, level: "read", callers: ["PERSON"], permission: { module: "leads", need: "read" },
      input: z.strictObject({
        fields: z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,120}$/)).min(1).max(10).optional().describe("Field names from this tool's own answer, such as source or customFields.course"),
        ...pageInput,
      }),
      async run({ caller, reader }, input) {
        const { allLeads, missing, notChecked, found, fields } = await readIncompleteLeads(caller, reader, input.fields, input.page, input.limit);
        const rows = (found?.data ?? []) as Array<Record<string, any>>;
        const value = (row: Record<string, any>, field: string) => (field.startsWith("customFields.") ? row.customFields?.[field.slice("customFields.".length)] : row[field]);
        return {
          data: compact({
            allLeads, missing, notChecked: notChecked.map(({ field }) => field),
            list: found ? {
              ...pageOf(found.meta),
              leads: rows.map((row) => compact({ id: row.id, name: row.name, owner: row.ownerName, createdAt: row.createdAt, empty: fields.filter(({ field }) => isEmpty(value(row, field))).map(({ label }) => label), url: recordLink("lead", row.id) })),
            } : null,
          }),
          recordType: "LEAD", recordIds: rows.map((row) => row.id),
        };
      },
    }),
  ],
};
