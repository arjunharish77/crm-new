import { designExportFields, type DesignRecords, type ReportDesign } from "@/lib/designed-report";
import { fieldCatalog, type FieldCatalog } from "@/lib/server/designed-reports/fields";

// Which of an admin's "ask before exporting" rules a designed report's file meets. A rule names a field of
// one module; a column of the report may say that field in another way (the lead's name on a task, the
// likely value of an opportunity), so what a column gives away is read from the field list itself.

const MODULE_OF = { leads: "LEADS", opportunities: "OPPORTUNITIES", activities: "ACTIVITIES", applications: "APPLICATIONS" } as Record<string, string>;
const EXPORT_MODULE: Record<DesignRecords, string> = { lead: "LEADS", opportunity: "OPPORTUNITIES", activity: "ACTIVITIES", task: "TASKS", case: "CASES", application: "APPLICATIONS" };
// A task field that says another one: what is due next on a lead, or whether a task is open or late.
const OF_TASKS: Record<string, string[]> = { nextTaskAt: ["dueAt"], openTaskCount: ["status"], isOpen: ["status"], isOverdue: ["status", "dueAt"] };
const LINK_KEY: Record<string, string> = { lead: "leadId", opportunity: "opportunityId" };

export type ExportField = { module: string; key: string };

export async function designExportColumns(tenantId: string, design: ReportDesign, drill: boolean): Promise<ExportField[]> {
  const catalogs = new Map<DesignRecords, FieldCatalog>();
  const found: ExportField[] = [];
  for (const { records, field: key } of designExportFields(design, drill)) {
    if (!catalogs.has(records)) catalogs.set(records, await fieldCatalog(tenantId, records));
    const field = catalogs.get(records)!.fields.get(key);
    const own = EXPORT_MODULE[records];
    // An admin names a custom field by its key or by what it is called.
    found.push({ module: own, key: key.replace(/^customFields\./, "") });
    if (!field) continue;
    for (const task of OF_TASKS[key] ?? []) found.push({ module: "TASKS", key: task });
    if (key.startsWith("customFields.")) found.push({ module: own, key: field.label });
    if (field.type === "person" || field.type === "team") found.push({ module: own, key: key.replace(/Team(?:Id)?$/, "").replace(/^owner$/, "ownerId") });
    if (LINK_KEY[field.type]) found.push({ module: own, key: LINK_KEY[field.type] });
    for (const [module, rule] of field.rules) if (MODULE_OF[module]) found.push({ module: MODULE_OF[module], key: rule });
  }
  return found;
}
