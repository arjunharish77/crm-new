// Which columns an automation may write. A step's settings name the fields to change; those
// names used to be pasted into SQL as column names, so a step could set tenantId/deletedAt/id or
// break out of the quoted name.
//
// AUTOMATION_STEP_WRITABLE_FIELDS: what a step's configuration may name -- the same fields the
// import updater allows (lead score is set by scoring rules only). Anything else a step names must be one of the tenant's
// custom fields for that record, written through CustomFieldValue.
// ENGINE_WRITABLE_COLUMNS: additionally the columns specific steps own (tags for tag_lead,
// completedAt/completedBy for complete_task, updatedAt everywhere, and the phone parts that
// follow a phone change).

export type AutomationRecordTable = "Lead" | "Opportunity" | "Activity";
export type AutomationWritableTable = AutomationRecordTable | "Task";

export const AUTOMATION_STEP_WRITABLE_FIELDS: Record<AutomationRecordTable, readonly string[]> = {
  Lead: ["name", "email", "phone", "company", "source", "status", "ownerId"],
  Opportunity: ["title", "amount", "expectedCloseDate", "priority", "stageId", "ownerId"],
  Activity: ["outcome", "notes", "dueAt", "completedAt"],
};

const TASK_COLUMNS = ["title", "description", "status", "priority", "ownerId", "dueAt", "reminderAt", "completedAt", "completedBy"];

const ENGINE_WRITABLE_COLUMNS: Record<AutomationWritableTable, ReadonlySet<string>> = {
  Lead: new Set([...AUTOMATION_STEP_WRITABLE_FIELDS.Lead, "phoneCountryCode", "phoneNational", "phoneReviewReason", "tags", "updatedAt"]),
  Opportunity: new Set([...AUTOMATION_STEP_WRITABLE_FIELDS.Opportunity, "updatedAt"]),
  Activity: new Set([...AUTOMATION_STEP_WRITABLE_FIELDS.Activity, "updatedAt", "updatedBy", "updatedSource"]),
  Task: new Set([...TASK_COLUMNS, "updatedAt"]),
};

export class AutomationFieldNotWritableError extends Error {
  readonly table: string;
  readonly field: string;
  constructor(table: string, field: string) {
    super(`AUTOMATION_FIELD_NOT_WRITABLE:${table}.${field}`);
    this.name = "AutomationFieldNotWritableError";
    this.table = table;
    this.field = field;
  }
}

export function normalizeAutomationField(field: string) {
  return String(field ?? "").trim().replace(/^(lead|opportunity|activity)\./, "");
}

export function isStepWritableStandardField(table: AutomationRecordTable, field: string) {
  return AUTOMATION_STEP_WRITABLE_FIELDS[table].includes(field);
}

export function assertEngineWritableColumn(table: AutomationWritableTable, column: string) {
  if (!ENGINE_WRITABLE_COLUMNS[table].has(column)) throw new AutomationFieldNotWritableError(table, column);
}

// Defence in depth: every name is already allow-listed, but a quoted identifier must never be
// able to end early.
export function quoteIdent(name: string) {
  return `"${String(name).replaceAll('"', '""')}"`;
}
