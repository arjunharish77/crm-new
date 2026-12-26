// What an import's preview needs to say which rows the workspace's field rules will refuse
// (owner's answer 36, 25 Dec 2026), before anything is written.
//
// One judgement: a row's custom values go through checkCustomFieldWrite, which ends in the same
// function the save itself uses (refusalOf in lib/repositories/custom-field-values-postgres.ts),
// with the values prepared the way the run prepares them (field permissions first) and the writer
// held the way the run's writer is (an import: rules, dependent dropdowns, and a parent dropdown
// changed without its dependent one, owner's answer 32). So for the same stored values the preview
// and the run can't disagree, and the message is the run's own.
//
// It stays fast for a large file: nothing is read for a row without custom columns or for a
// record type without rules; the stored values of the records a file updates are read a batch of
// rows at a time, never all at once; and a row that passes leaves its values behind for a later
// row of the same file that updates the same record, as the run would.
import { describeFieldRuleErrors, isDropdownType, ruleFieldsFromRows, type FieldRuleMode } from "@/lib/field-rules";
import type { FieldPermissionModule, FieldPermissionUser } from "@/lib/field-permission-map";
import type { ChangeSource } from "@/lib/change-source";
import { query } from "@/lib/db/query";
import {
  checkCustomFieldWrite, customFieldCheckContext, customFieldInputOf, listCustomFieldDefinitions, loadCustomFieldValues,
  type CustomFieldDefinition, type CustomFieldRefusal,
} from "@/lib/repositories/custom-field-values-postgres";
import { sanitizeWritePayload } from "@/lib/server/field-permissions";
import { fieldRuleModeFor } from "@/lib/server/field-rules";

type CheckedModule = "LEAD" | "OPPORTUNITY";
type ImportUser = FieldPermissionUser & { id: string; tenantId: string | null; changeSource?: ChangeSource | null };

const MODULES: Record<CheckedModule, { permission: FieldPermissionModule; noun: string }> = {
  LEAD: { permission: "leads", noun: "lead" },
  OPPORTUNITY: { permission: "opportunities", noun: "opportunity" },
};

/** A row the rules refuse: the run's own message for it, and the reason rows are grouped by. */
export type ImportRowProblem = { message: string; reason: string };

type TypeFacts = {
  definitions: CustomFieldDefinition[];
  /** Whether any field of this type has a rule or a dependency: only then are stored values read. */
  ruled: boolean;
  mode: FieldRuleMode;
  context: { phoneCountry?: Parameters<typeof checkCustomFieldWrite>[0]["phoneCountry"]; timeZone?: string };
};

// The reason a refused row is counted under, in plain words. A row with several problems is
// counted once, under its first, so the counts add up to the rows that won't be imported.
function reasonOf(refusal: CustomFieldRefusal, definitions: CustomFieldDefinition[], noun: string): string {
  const [key] = Object.keys(refusal.errors);
  const left = refusal.leftBehind.find((item) => item.parentKey === key);
  if (left) return `${left.parentLabel} would change, but the ${noun}'s ${left.childLabel} doesn't belong to the new ${left.parentLabel}`;
  const field = ruleFieldsFromRows(definitions).find((item) => item.key === key);
  if (field?.dependsOn && isDropdownType(field.type)) return `${field.label} isn't a choice for its ${field.dependsOn.parentLabel}`;
  return describeFieldRuleErrors(definitions, { [key]: refusal.errors[key] });
}

export class ImportFieldChecker {
  private readonly types = new Map<string, TypeFacts>();
  /** Stored values of the records the rows at hand update (one batch), and of those an earlier row of this file changed. */
  private stored = new Map<string, Record<string, unknown>>();
  private readonly changed = new Map<string, Record<string, unknown>>();
  private readonly typeOf = new Map<string, string | null>();
  private readonly writer: ImportUser;
  readonly now = new Date();

  constructor(user: ImportUser, private readonly module: CheckedModule) {
    // As the run's writer: an import is held to the rules, and to answer 32.
    this.writer = { ...user, changeSource: { kind: "IMPORT" } };
  }

  private async facts(typeId: string | null): Promise<TypeFacts> {
    const key = typeId ?? "";
    const known = this.types.get(key);
    if (known) return known;
    const tenantId = this.writer.tenantId!;
    const definitions = (await listCustomFieldDefinitions(tenantId, this.module, typeId)) ?? [];
    const facts: TypeFacts = {
      definitions,
      ruled: definitions.some((definition) => definition.ruleConfig || definition.dependency),
      mode: fieldRuleModeFor(this.writer, MODULES[this.module].permission, typeId),
      context: await customFieldCheckContext(tenantId, definitions),
    };
    this.types.set(key, facts);
    return facts;
  }

  /**
   * Before a batch of rows is checked: the stored values of the existing records those rows would
   * update (only the ones with custom columns), in one read, and for opportunities their types.
   */
  async load(existingIds: string[]): Promise<void> {
    this.stored = new Map();
    const ids = [...new Set(existingIds)];
    if (!ids.length || !this.writer.tenantId) return;
    const tenantId = this.writer.tenantId;
    if (this.module === "OPPORTUNITY") {
      const unknown = ids.filter((id) => !this.typeOf.has(id));
      if (unknown.length) {
        const rows = (await query<{ id: string; typeId: string | null }>(`select id, "opportunityTypeId"::text as "typeId" from "Opportunity" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, unknown])) ?? [];
        for (const row of rows) this.typeOf.set(String(row.id), row.typeId ?? null);
      }
    }
    const wanted: string[] = [];
    for (const id of ids) {
      if (this.changed.has(id)) continue;
      if ((await this.facts(this.module === "LEAD" ? null : this.typeOf.get(id) ?? null)).ruled) wanted.push(id);
    }
    if (wanted.length) this.stored = await loadCustomFieldValues(tenantId, this.module, wanted);
  }

  /**
   * A row creates a record, and a later row of the same file may be its duplicate: the run finds the
   * new record; the preview knows it by `name`, a name of its own in place of the id the record
   * doesn't have yet, and passes that name as the later row's `existingId`. For a row that isn't
   * given to check() (it has no custom columns); check() does the same for a row that is.
   */
  created(name: string, payload: Record<string, unknown>): void {
    if (this.module === "OPPORTUNITY") this.typeOf.set(name, payload.opportunityTypeId ? String(payload.opportunityTypeId) : null);
  }

  /**
   * Whether the run would refuse this row for its custom values, and why; null when it wouldn't.
   * `existingId`: the record the row updates (its stored values were asked for with load(); or the
   * name of a record an earlier row of the file creates); null for a row that creates one, and then
   * `createsAs` names the new record so that a later duplicate row is judged against what this row
   * leaves on it. Throws as the run does for a value of the wrong kind.
   */
  async check(payload: Record<string, unknown>, existingId: string | null, createsAs: string | null = null): Promise<ImportRowProblem | null> {
    if (!existingId && createsAs) this.created(createsAs, payload);
    if (!this.writer.tenantId) return null;
    const { permission, noun } = MODULES[this.module];
    // The run's own way to the values: an update takes the row's custom columns, a new record also
    // what a form would send; both drop what this person can't change.
    const input = existingId
      ? (payload.customFields && typeof payload.customFields === "object" ? (payload.customFields as Record<string, unknown>) : null)
      : customFieldInputOf(payload);
    if (!input || !Object.keys(input).length) return null;
    let typeId: string | null = null;
    if (this.module === "OPPORTUNITY") {
      // A new opportunity without a type fails in the run for that, before its fields are looked at.
      if (!existingId && !payload.opportunityTypeId) return null;
      typeId = existingId ? this.typeOf.get(existingId) ?? null : String(payload.opportunityTypeId);
    }
    const facts = await this.facts(typeId);
    const values = sanitizeWritePayload(this.writer as never, permission, input, typeId).sanitized;
    const current = existingId ? this.changed.get(existingId) ?? this.stored.get(existingId) ?? {} : {};
    const { refusal, after } = checkCustomFieldWrite({ definitions: facts.definitions, values, current, mode: facts.mode, now: this.now, ...facts.context });
    if (refusal) return { message: describeFieldRuleErrors(facts.definitions, refusal.errors), reason: reasonOf(refusal, facts.definitions, noun) };
    // What the record holds once this row is in: a later row of the file that updates it is judged against that.
    const leftOn = existingId ?? createsAs;
    if (leftOn && facts.ruled) this.changed.set(leftOn, after);
    return null;
  }
}

/** A checker for this import, or null when its records have no field rules to check (activities). */
export function importFieldChecker(user: ImportUser, module: string): ImportFieldChecker | null {
  if (!user.tenantId || (module !== "LEAD" && module !== "OPPORTUNITY")) return null;
  return new ImportFieldChecker(user, module);
}
