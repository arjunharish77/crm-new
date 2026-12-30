import { query, queryOne } from "@/lib/db/query";
import {
  ACTION_WORDS, RECORD_ACCESS_WORDS, RECORD_ACTION_ROUTES, TEMPLATE_ACTIONS, TOGETHER, countText, explainRecord, explainSeeing, lastAgreeing, levelFromChecks, markRightsOff, markWorkspaceOff, partLine, signInBlock,
  type AccessReview, type ActionCell, type ActionRoute, type FieldGroup, type FieldLine, type PeoplePage, type RecordCount, type ReviewLine, type ReviewTone, type TypeRow, type WhyAnswer,
} from "@/lib/access-review";
import { canUseApplications } from "@/lib/application-access";
import { campaignRightsFor } from "@/lib/communication-campaigns/state-machine";
import { fieldPermissionMap, type FieldAccess, type FieldPermissionModule } from "@/lib/field-permission-map";
import { PERMISSION_MODULES, canUseModule, effectiveModuleLevels, moduleRequirementForRequest, savedReportRights, type ModuleLevel } from "@/lib/module-access";
import { canSeeJourneys, canUseMessageCampaigns, canViewMetrics, isWorkspaceAdmin } from "@/lib/navigation-access";
import { REPORT_AUDIENCE, canSeeReport, type ReportAudience } from "@/lib/report-access";
import { buildLeadWhere } from "@/lib/repositories/leads-postgres";
import { buildWhere as buildOpportunityWhere } from "@/lib/repositories/opportunities-postgres";
import { buildWhere as buildTaskWhere } from "@/lib/repositories/tasks-postgres";
import { getActingUserById } from "@/lib/server/acting-user";
import { canUseApprovalInbox } from "@/lib/server/approval-inbox";
import { canOpenEveryCase } from "@/lib/server/case-access";
import { exportAccessDenial, type ExportModuleName } from "@/lib/server/exports";
import { isLeadPhoneHiddenFor } from "@/lib/server/field-permissions";
import { hasIntegrationsAccess } from "@/lib/server/integrations-access";
import { isTicketAdmin } from "@/lib/server/internal-tickets/access";
import { listModulesForTenantAdmin } from "@/lib/server/module-access";
import { getEffectiveModuleStates } from "@/lib/server/module-entitlements";
import { AccessDeniedError } from "@/lib/server/module-access-error";
import { getPartnerProfileByUserId } from "@/lib/server/partner-access";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { recordAccessLevel, reportingLineSql, usesHierarchy } from "@/lib/server/record-scope";
import { reportsTo } from "@/lib/server/reporting-line";
import { visiblePeople } from "@/lib/server/reports/people";
import { assertCanChangeOwner } from "@/lib/server/template-access";
import { getWorkspaceNetworkPolicy } from "@/lib/server/workspace-networks";
import { deniedTypeIds, templateActionSetting, templateAllows, templateScope, type TemplateAction, type TemplateRecordModule } from "@/lib/template-actions";
import { TEMPLATE_BASE_FIELDS } from "@/lib/template-fields";
import { canBulkCallWithVoiceBots, voiceBotAccess } from "@/lib/voice-bot-access-level";

// The access check (old checklist item #120): what one person can see and do, as the server would
// decide it now. The person is built exactly as a request of theirs builds them (getActingUserById:
// the same reader as auth.ts, with the platform-admin two-factor rule), and every answer below is
// what one of the enforcing functions returns for that person. This file adds the words and names
// the setting each answer comes from; it decides nothing. Read-only, for workspace admins.
//
// Naming the setting: the role and each permission template are also asked alone (the same
// function, a person holding only that one), and the last one that alone gives the final answer is
// named (lastAgreeing). When none does, the page says they decide it together.

type Admin = { id: string; tenantId: string | null };
type Person = NonNullable<Awaited<ReturnType<typeof getActingUserById>>>;
type PersonRow = { id: string; name: string; email: string; teamId: string | null; teamName: string | null; managerId: string | null; managerName: string | null };
type Layer = { from: string; only: Person };

const ADMIN_FROM = "Workspace admin";
const ADMINS_ONLY = "Only workspace admins";
const WORKSPACE_OFF = "Switched off for this workspace";

async function personRow(tenantId: string, id: string): Promise<PersonRow | null> {
  return queryOne<PersonRow>(
    `select u.id::text as id, coalesce(nullif(u.name, ''), u.email) as name, u.email, u."teamId"::text as "teamId", t.name as "teamName",
            u."managerId"::text as "managerId", coalesce(nullif(m.name, ''), m.email) as "managerName"
     from "User" u
     left join "Team" t on t."tenantId" = u."tenantId" and t.id = u."teamId"
     left join "User" m on m."tenantId" = u."tenantId" and m.id = u."managerId"
     where u."tenantId" = $1 and u.id::text = $2 limit 1`,
    [tenantId, id],
  );
}

/**
 * The person as their own request would build them. A person of another workspace doesn't exist
 * here: USER_NOT_FOUND, which every route answers as a 404.
 */
export async function loadReviewedPerson(admin: Admin, personId: string): Promise<{ person: Person; row: PersonRow }> {
  if (!admin.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const row = await personRow(admin.tenantId, String(personId));
  if (!row) throw new Error("USER_NOT_FOUND");
  const person = await getActingUserById(row.id);
  if (!person || person.tenantId !== admin.tenantId) throw new Error("USER_NOT_FOUND");
  return { person, row };
}

const roleName = (person: Person) => (person.role?.name ? String(person.role.name) : null);
const isAdmin = (person: Person) => !!(person.isTenantAdmin || person.isPlatformAdmin);
const adminFrom = (person: Person) => (person.isTenantAdmin ? `${ADMIN_FROM} (the role ${roleName(person) ?? ""} has Admin & Settings at Full)`.replace("  ", " ") : "Platform admin");
const roleFrom = (person: Person) => (roleName(person) ? `Role: ${roleName(person)}` : "No role");
const notSet = (person: Person) => (roleName(person) ? `Not set in the role ${roleName(person)} or a template` : "Not set in a role or a template");
// A platform admin who hasn't turned on two-factor is built as an ordinary user, but the sign-in checks still see the admin.
const blockOf = (person: Person) => signInBlock({ ...person, isPlatformAdmin: person.isPlatformAdmin || !!(person as any).platformAdminMfaPending });

// The role alone, then each template alone, in the order the server applies them.
function layersOf(person: Person): Layer[] {
  const bare = { ...person, isTenantAdmin: false, isPlatformAdmin: false };
  return [
    { from: roleFrom(person), only: { ...bare, permissionTemplates: [] } },
    ...person.permissionTemplates.map((template: any) => ({ from: `Permission template: ${template.name}`, only: { ...bare, role: null, permissionTemplates: [template] } })),
  ];
}

// ------------------------------------------------------------------------------------------ parts

function moduleFrom(person: Person, layers: Layer[], key: string, set: ModuleLevel | undefined): string {
  if (isAdmin(person)) return adminFrom(person);
  if (set === undefined) return notSet(person);
  return lastAgreeing(layers.map((layer) => ({ from: layer.from, value: effectiveModuleLevels(layer.only)[key] })), set) ?? TOGETHER;
}

function partsOf(person: Person, layers: Layer[]): ReviewLine[] {
  const levels = effectiveModuleLevels(person);
  const lines: ReviewLine[] = [];
  for (const entry of PERMISSION_MODULES) {
    const set = isAdmin(person) ? "full" : levels[entry.key];
    const from = moduleFrom(person, layers, entry.key, set);
    if (entry.key === "admin") {
      lines.push({ key: entry.key, label: "Settings", value: person.isTenantAdmin || person.isPlatformAdmin ? "Workspace admin" : "Not an admin", detail: person.isTenantAdmin || person.isPlatformAdmin ? "Can open and change every setting, users and roles included" : "Workspace settings, users and roles are closed", from: isAdmin(person) ? adminFrom(person) : roleFrom(person), tone: isAdmin(person) ? "ok" : "off" });
      continue;
    }
    if (entry.key === "integrations") {
      const allowed = hasIntegrationsAccess(person);
      lines.push({ key: entry.key, label: entry.label, value: allowed ? "Can manage" : "Can't manage", detail: allowed ? "Webhooks, lead capture and connected systems" : "Only admins and roles with Integrations at Full manage them", from: isAdmin(person) ? adminFrom(person) : roleFrom(person), tone: allowed ? "ok" : "off" });
      continue;
    }
    if (entry.key === "voiceBots") {
      const access = voiceBotAccess(person);
      const level: ModuleLevel = access === "manage" ? "full" : access === "use" ? "write" : access === "view" ? "read" : "none";
      const words = entry.levelLabels?.[level] ?? { label: access, description: "" };
      lines.push({ key: entry.key, label: entry.label, value: words.label, detail: words.description, from: set === undefined ? `${notSet(person)}, which means use` : from, tone: level === "full" ? "ok" : level === "none" ? "off" : "limited", level });
      continue;
    }
    const level = levelFromChecks({ read: canUseModule(person, entry.key, "read", levels), write: canUseModule(person, entry.key, "write", levels), full: canUseModule(person, entry.key, "full", levels) });
    lines.push(partLine(entry.key, set, level, from));
  }
  return lines;
}

// ------------------------------------------------------------------------------------- record types

type TypeInfo = { id: string; name: string };

/** May this person call the route? The module check every request passes first (auth.ts). */
function routeOpen(person: Person, route: ActionRoute): { open: boolean; moduleKey: string | null } {
  const requirement = moduleRequirementForRequest(route.method, route.path);
  if (!requirement) return { open: true, moduleKey: null };
  return { open: canUseModule(person, requirement.module.key, requirement.need), moduleKey: requirement.module.key };
}

type RoutedModule = Exclude<TemplateRecordModule, "applications">;
const EXPORT_MODULE: Record<RoutedModule, ExportModuleName> = { leads: "LEADS", opportunities: "OPPORTUNITIES", activities: "ACTIVITIES" };

function exportDenialFrom(person: Person, layers: Layer[], parts: ReviewLine[], denial: string): string {
  if (denial === "PARTNER") return "Partner logins can't export this";
  if (denial === "ADMIN_ONLY") return ADMINS_ONLY;
  if (denial.startsWith("MODULE_DISABLED:")) return WORKSPACE_OFF;
  if (denial.startsWith("ROLE:")) return partFrom(parts, denial.slice("ROLE:".length));
  if (denial.startsWith("TEMPLATE:")) return templateFrom(layers, "lead", "export", false);
  return TOGETHER;
}

function partFrom(parts: ReviewLine[], moduleKey: string | null): string {
  const part = parts.find((line) => line.key === moduleKey);
  return part ? `${part.label}: ${part.value} · ${part.from}` : TOGETHER;
}

function templateFrom(layers: Layer[], scope: string, action: TemplateAction, final: boolean): string {
  return lastAgreeing(layers.map((layer) => ({ from: layer.from, value: templateActionSetting(layer.only, scope, action) })), final) ?? TOGETHER;
}

function actionCell(person: Person, layers: Layer[], parts: ReviewLine[], module: RoutedModule, action: TemplateAction, typeId: string | null): ActionCell {
  const scope = templateScope(module, typeId);
  const setting = scope ? templateActionSetting(person, scope, action) : null;
  const byTemplate = templateAllows(person, module, action, typeId);
  const templateSource = () => (scope && setting !== null ? templateFrom(layers, scope, action, setting) : null);

  if (action === "import") {
    if (!isWorkspaceAdmin(person)) return { allowed: false, from: ADMINS_ONLY };
    return { allowed: byTemplate, from: adminFrom(person) };
  }
  if (action === "export") {
    const denial = exportAccessDenial(person as any, EXPORT_MODULE[module]);
    if (denial) return { allowed: false, from: exportDenialFrom(person, layers, parts, denial) };
    if (!byTemplate) return { allowed: false, from: templateSource() ?? TOGETHER };
    return { allowed: true, from: isAdmin(person) ? adminFrom(person) : templateSource() ?? partFrom(parts, module) };
  }
  const route = RECORD_ACTION_ROUTES[module][action];
  if (!route) return null;
  const { open, moduleKey } = routeOpen(person, route);
  if (!open) return { allowed: false, from: partFrom(parts, moduleKey) };
  if (!byTemplate) return { allowed: false, from: templateSource() ?? TOGETHER };
  return { allowed: true, from: isAdmin(person) ? adminFrom(person) : templateSource() ?? partFrom(parts, moduleKey) };
}

// Applications have rights of their own in a role (canUseApplications), which asks the template as well.
const APPLICATION_RIGHT: Partial<Record<TemplateAction, "read" | "create" | "update">> = { view: "read", create: "create", edit: "update", export: "read" };
function applicationCell(person: Person, layers: Layer[], action: TemplateAction): ActionCell {
  if (action === "import" && !isWorkspaceAdmin(person)) return { allowed: false, from: ADMINS_ONLY };
  if (action === "import") return { allowed: true, from: adminFrom(person) };
  const right = APPLICATION_RIGHT[action];
  if (!right) return null;
  if (isAdmin(person)) return { allowed: true, from: adminFrom(person) };
  const setting = templateActionSetting(person, "application", action);
  const allowed = canUseApplications(person, right) && templateAllows(person, "applications", action);
  return { allowed, from: setting === null || (!allowed && setting) ? roleFrom(person) : templateFrom(layers, "application", action, setting) };
}

function typeRow(person: Person, layers: Layer[], parts: ReviewLine[], module: RoutedModule, group: string, key: string, label: string, typeId: string | null): TypeRow {
  const cells = Object.fromEntries(TEMPLATE_ACTIONS.map((action) => [action, actionCell(person, layers, parts, module, action, typeId)])) as TypeRow["cells"];
  return { key, group, label, cells };
}

function typesOf(person: Person, layers: Layer[], parts: ReviewLine[], opportunityTypes: TypeInfo[], activityTypes: TypeInfo[]): TypeRow[] {
  const rows = [typeRow(person, layers, parts, "leads", "Leads", "lead", "Leads", null)];
  for (const [module, group, prefix, types, every, others] of [
    ["opportunities", "Opportunities", "opportunity", opportunityTypes, "Every opportunity type", "All other opportunity types"],
    ["activities", "Activities", "activity", activityTypes, "Every activity type", "All other activity types"],
  ] as const) {
    // A type gets a line of its own only where a template sets something for it.
    const own = isAdmin(person) ? [] : types.filter((type) => templateActionSetting(person, `${prefix}:${type.id}`, "view") !== null);
    for (const type of own) rows.push(typeRow(person, layers, parts, module, group, `${prefix}:${type.id}`, type.name, type.id));
    if (own.length < types.length || !types.length) rows.push(typeRow(person, layers, parts, module, group, prefix, own.length ? others : every, null));
  }
  rows.push({ key: "application", group: "Applications", label: "Applications", cells: Object.fromEntries(TEMPLATE_ACTIONS.map((action) => [action, applicationCell(person, layers, action)])) as TypeRow["cells"] });
  return rows;
}

// ------------------------------------------------------------------------------------------ fields

type CustomField = { key: string; label: string };

function fieldLines(person: Person, layers: Layer[], module: FieldPermissionModule, scope: "lead" | "opportunity" | "activity" | "application", typeId: string | null, custom: Map<string, string>): FieldLine[] {
  const map = fieldPermissionMap(person, module, typeId);
  const order = TEMPLATE_BASE_FIELDS[scope].map((field) => field.key);
  return Object.entries(map)
    .filter((entry): entry is [string, Exclude<FieldAccess, "editable">] => entry[1] === "hidden" || entry[1] === "readonly")
    .map(([key, access]) => ({
      key,
      label: TEMPLATE_BASE_FIELDS[scope].find((field) => field.key === key)?.label ?? custom.get(key) ?? "A field that no longer exists",
      access,
      from: lastAgreeing(layers.map((layer) => ({ from: layer.from, value: fieldPermissionMap(layer.only, module, typeId)[key] })), access) ?? TOGETHER,
    }))
    .sort((a, b) => (order.indexOf(a.key) + 1 || 999) - (order.indexOf(b.key) + 1 || 999) || a.label.localeCompare(b.label));
}

function fieldsOf(person: Person, layers: Layer[], opportunityTypes: TypeInfo[], activityTypes: TypeInfo[], customFields: CustomField[]): FieldGroup[] {
  const custom = new Map(customFields.map((field) => [field.key, field.label]));
  const groups: FieldGroup[] = [];
  const lead = fieldLines(person, layers, "leads", "lead", null, custom);
  if (lead.length) groups.push({ key: "lead", label: "Leads", fields: lead });
  const application = fieldLines(person, layers, "applications", "application", null, custom);
  if (application.length) groups.push({ key: "application", label: "Applications", fields: application });
  for (const [module, scope, types, every] of [
    ["opportunities", "opportunity", opportunityTypes, "Every opportunity type"],
    ["activities", "activity", activityTypes, "Every activity type"],
  ] as const) {
    const perType = types.map((type) => ({ type, fields: fieldLines(person, layers, module, scope, type.id, custom) }));
    const signature = (fields: FieldLine[]) => JSON.stringify(fields.map((field) => [field.key, field.access, field.from]));
    const base = fieldLines(person, layers, module, scope, null, custom);
    // The same rules for every type read better as one group.
    if (!perType.length || perType.every((entry) => signature(entry.fields) === signature(base))) {
      if (base.length) groups.push({ key: scope, label: every, fields: base });
      continue;
    }
    for (const entry of perType) if (entry.fields.length) groups.push({ key: `${scope}:${entry.type.id}`, label: `${entry.type.name} ${module}`, fields: entry.fields });
  }
  return groups;
}

function fieldNotesOf(person: Person): string[] {
  const notes: string[] = [];
  if (isLeadPhoneHiddenFor(person)) notes.push("Phone numbers are hidden from them everywhere: call logs, call lists, notes and messages. Their calls are placed without showing the number.");
  if (isFieldHidden(person, "leads", "email")) notes.push("Email addresses are hidden from them everywhere, also inside notes and messages.");
  if (isFieldHidden(person, "leads", "name")) notes.push("The lead's name is hidden from them, also inside that lead's tasks and notifications.");
  return notes;
}

// ------------------------------------------------------------------------------------------ rights

function yesNo(key: string, label: string, allowed: boolean, from: string, detail?: string, words: [string, string] = ["Yes", "No"]): ReviewLine {
  return { key, label, value: allowed ? words[0] : words[1], detail, from, tone: allowed ? "ok" : "off" };
}

async function ownerChange(person: Person, entityType: "LEAD" | "OPPORTUNITY"): Promise<boolean> {
  try {
    await assertCanChangeOwner(person, entityType, []);
    return true;
  } catch (error) {
    if (error instanceof AccessDeniedError) return false;
    throw error;
  }
}

const reportOf = (audience: ReportAudience) => Object.entries(REPORT_AUDIENCE).find(([, value]) => value === audience)?.[0] ?? null;

async function rightsOf(person: Person, layers: Layer[], parts: ReviewLine[], types: TypeRow[], opportunityTypes: TypeInfo[], activityTypes: TypeInfo[]): Promise<ReviewLine[]> {
  const admin = isAdmin(person);
  const role = admin ? adminFrom(person) : roleFrom(person);
  const lines: ReviewLine[] = [];
  const names = (list: TypeInfo[], ids: string[]) => list.filter((type) => ids.includes(type.id)).map((type) => type.name);

  // Export, per kind of record. Types a template leaves out of the file are named.
  for (const [module, label, list] of [["leads", "Export leads", []], ["opportunities", "Export opportunities", opportunityTypes], ["activities", "Export activities", activityTypes]] as const) {
    const denial = exportAccessDenial(person as any, EXPORT_MODULE[module]);
    const left = module === "leads" ? [] : names(list as TypeInfo[], deniedTypeIds(person, module, "export"));
    if (denial) lines.push(yesNo(`export-${module}`, label, false, exportDenialFrom(person, layers, parts, denial)));
    else if (left.length) lines.push({ key: `export-${module}`, label, value: "Yes, except some types", detail: `Left out of the file: ${left.join(", ")}`, from: "Permission template (see Record types)", tone: "limited" });
    else lines.push(yesNo(`export-${module}`, label, true, admin ? role : partFrom(parts, module)));
  }
  for (const [name, label] of [["TASKS", "Export tasks"], ["REPORTS", "Export reports"]] as const) {
    const denial = exportAccessDenial(person as any, name);
    lines.push(yesNo(`export-${name.toLowerCase()}`, label, !denial, denial ? exportDenialFrom(person, layers, parts, denial) : admin ? role : partFrom(parts, name.toLowerCase())));
  }
  lines.push(yesNo("import", "Import records from a file", isWorkspaceAdmin(person), admin ? role : ADMINS_ONLY));

  // Bulk changes and delete on leads go through the same check as one lead (Record types).
  const lead = types.find((row) => row.key === "lead")!;
  const leadEdit = lead.cells.edit!;
  const leadDelete = lead.cells.delete!;
  lines.push(yesNo("bulk-status", "Change many leads at once", leadEdit.allowed, leadEdit.from, "Status and do-not-contact flags; each lead is still checked one by one"));
  lines.push(yesNo("delete-leads", "Delete leads", leadDelete.allowed, leadDelete.from));
  const opportunityDelete = types.filter((row) => row.group === "Opportunities").map((row) => row.cells.delete!);
  const someDelete = opportunityDelete.some((cell) => cell.allowed);
  const everyDelete = opportunityDelete.every((cell) => cell.allowed);
  lines.push(everyDelete || !someDelete
    ? yesNo("delete-opportunities", "Delete opportunities", everyDelete, opportunityDelete.find((cell) => cell.allowed === everyDelete)?.from ?? TOGETHER)
    : { key: "delete-opportunities", label: "Delete opportunities", value: "Some types only", from: "Permission template (see Record types)", tone: "limited" });

  for (const [entity, label] of [["LEAD", "Change the owner of leads"], ["OPPORTUNITY", "Change the owner of opportunities"]] as const) {
    const allowed = await ownerChange(person, entity);
    lines.push(yesNo(`owner-${entity.toLowerCase()}`, label, allowed, admin ? role : allowed ? "Edit is allowed and the Owner field isn't read only" : "Needs Edit on the record and an Owner field that isn't read only or hidden (see Record types and Fields)",
      entity === "OPPORTUNITY" && allowed && !admin ? "A type where Edit is off, or its Owner field is read only, is still refused" : undefined));
  }

  const rights = campaignRightsFor(person);
  // A switch is off unless the role or a template turns it on, so whichever alone answers yes is the one that gives it.
  const givenBy = (asks: (only: Person) => boolean) => layers.filter((layer) => asks(layer.only)).map((layer) => layer.from).join(", ") || TOGETHER;
  const switchFrom = (allowed: boolean, right: "manage" | "approve") => (person.isTenantAdmin ? adminFrom(person) : allowed ? givenBy((only) => campaignRightsFor(only)[right]) : person.isPartner ? "Partner logins never get this" : "Not switched on in the role or a template");
  lines.push(yesNo("approve-requests", "Approve exports, payouts and other requests", isWorkspaceAdmin(person), admin ? role : ADMINS_ONLY));
  lines.push(yesNo("approvals-inbox", "Open the approvals inbox", canUseApprovalInbox(person as any), admin ? role : rights.approve ? switchFrom(true, "approve") : canUseApprovalInbox(person as any) ? "People report to them: they decide on those people's points" : "Only admins, people who approve email campaigns, and managers while Gamification is on"));
  lines.push(yesNo("email-campaigns-manage", "Create and send email campaigns", rights.manage, switchFrom(rights.manage, "manage")));
  lines.push(yesNo("email-campaigns-approve", "Approve email campaigns", rights.approve, switchFrom(rights.approve, "approve"), rights.approve ? "Never their own" : undefined));
  lines.push(yesNo("message-campaigns", "WhatsApp and SMS campaigns", canUseMessageCampaigns(person, true), admin ? role : ADMINS_ONLY));
  lines.push(yesNo("journeys", "Marketing journeys", canSeeJourneys(person, true), role));
  const bulkCalls = canBulkCallWithVoiceBots(person);
  lines.push(yesNo("voice-bot-bulk", "Voice bot calls to many leads at once", bulkCalls, admin ? role : bulkCalls ? givenBy(canBulkCallWithVoiceBots) : "Needs Voice bots at Use or more and the bulk calls switch"));

  const applications = (["read", "create", "update", "manage"] as const).filter((action) => canUseApplications(person, action));
  lines.push({ key: "applications", label: "Applications", value: applications.length === 4 ? "Everything" : applications.length ? applications.map((action) => ({ read: "view", create: "add", update: "change", manage: "manage" })[action]).join(", ").replace(/^./, (letter) => letter.toUpperCase()) : "No access", from: role, tone: applications.length === 4 ? "ok" : applications.length ? "limited" : "off" });
  const everyCase = canOpenEveryCase(person);
  lines.push({ key: "cases", label: "Cases", value: everyCase ? "Every case" : "Not every case", detail: everyCase ? undefined : "A case opens for its owner, the members of its queue and people who can open its lead", from: role, tone: everyCase ? "ok" : "limited" });
  if (person.isPartner || !canUseModule(person, "internalTickets", "read")) lines.push({ key: "internal-tickets", label: "Internal tickets", value: "No access", from: person.isPartner ? "Partner logins never get this" : partFrom(parts, "internalTickets"), tone: "off" });
  else if (isTicketAdmin(person)) lines.push({ key: "internal-tickets", label: "Internal tickets", value: "Every ticket that isn't private", detail: "A private one opens only for the people on it and the people its category names", from: role, tone: "ok" });
  else lines.push({ key: "internal-tickets", label: "Internal tickets", value: "Not every ticket", detail: "Their own, their team's, those they follow, those of people below them, and categories everyone can see. Private ones only if they are on it or its category names them", from: "Each category's settings", tone: "limited" });

  const portalsOpen = !person.isPartner && canUseModule(person, "portals", "read");
  lines.push(!portalsOpen
    ? { key: "portal-submissions", label: "Portal submissions", value: "No access", from: person.isPartner ? "Partner logins never get this" : partFrom(parts, "portals"), tone: "off" }
    : { key: "portal-submissions", label: "Portal submissions", value: admin ? "Every submission" : "Not every submission", detail: admin ? undefined : "Those of leads they can open", from: role, tone: admin ? "ok" : "limited" });
  lines.push(yesNo("portal-publish", "Publish a portal to live", portalsOpen && isWorkspaceAdmin(person), admin ? role : ADMINS_ONLY));

  for (const [audience, key, label] of [["MANAGER", "reports-manager", "Reports for managers"], ["ALL_RECORDS", "reports-workspace", "Workspace-wide reports"], ["PAYOUTS", "reports-payouts", "Payout reports"]] as const) {
    const report = reportOf(audience);
    // A closed Reports module (or, for payout reports, Payouts that was never granted) is the reason before the role's record access is.
    const closedBy = !canUseModule(person, "reports", "read") ? "reports" : audience === "PAYOUTS" ? "payouts" : null;
    if (report) lines.push(yesNo(key, label, canSeeReport(person, report), admin || !closedBy ? role : partFrom(parts, closedBy)));
  }
  lines.push(yesNo("reports-save", "Save and change their own reports", savedReportRights(person).create, admin ? role : partFrom(parts, "reports")));
  lines.push(yesNo("metrics", "Metrics page", canViewMetrics(person), role));
  return lines;
}

// ----------------------------------------------------------------------------------------- records

const TOTALS = {
  leads: `select count(*)::int as count from "Lead" where "tenantId" = $1 and "mergedIntoId" is null`,
  opportunities: `select count(*)::int as count from "Opportunity" where "tenantId" = $1 and "mergedIntoId" is null`,
  tasks: `select count(*)::int as count from "Task" where "tenantId" = $1`,
} as const;
// `list`: the route of the kind's own list. `where`: the condition that list puts on its query.
const KINDS = [
  { key: "leads", label: "leads", one: "lead", table: "Lead", list: "/api/leads", where: (person: Person) => buildLeadWhere(person as any, null) },
  { key: "opportunities", label: "opportunities", one: "opportunity", table: "Opportunity", list: "/api/opportunities", where: (person: Person) => buildOpportunityWhere(person as any, null) },
  { key: "tasks", label: "tasks", one: "task", table: "Task", list: "/api/tasks", where: (person: Person) => buildTaskWhere(person as any, {}) },
] as const;

/** Whether the person's request for a kind's list gets past the module check at all. */
function listOpen(person: Person, list: string): boolean {
  const requirement = moduleRequirementForRequest("GET", list);
  return !requirement || canUseModule(person, requirement.module.key, requirement.need);
}

const countOf = async (sql: string, values: unknown[]) => (await queryOne<{ count: number }>(sql, values))?.count ?? 0;

/** What the person's own lists return, beside what the workspace holds. `ownerId` narrows both to one owner's records. */
async function recordCounts(person: Person, ownerId: string | null = null): Promise<RecordCount[]> {
  return Promise.all(KINDS.map(async (kind) => {
    const where = kind.where(person);
    const mine = ownerId ? { sql: `${where.sql} and "ownerId" = $${where.values.length + 1}`, values: [...where.values, ownerId] } : where;
    const [visible, total] = await Promise.all([
      // A closed module refuses the list before any record is read.
      listOpen(person, kind.list) ? countOf(`select count(*)::int as count from "${kind.table}" ${mine.sql}`, mine.values) : Promise.resolve(0),
      countOf(`${TOTALS[kind.key]}${ownerId ? ` and "ownerId" = $2` : ""}`, ownerId ? [person.tenantId, ownerId] : [person.tenantId]),
    ]);
    return { key: kind.key, label: kind.label, one: kind.one, visible, total };
  }));
}

/** Everyone below the person in the reporting line: the server's own list (record-scope.ts). */
async function reportingLineIds(person: Person): Promise<string[]> {
  if (!usesHierarchy(person)) return [];
  const rows = await query<{ id: string }>(`select id::text as id from "User" where "tenantId" = $1 and id in ${reportingLineSql(2, 1)}`, [person.tenantId, person.id]);
  return rows.map((row) => row.id);
}

function recordAccessFrom(person: Person): string {
  if (person.isPartner) return `Partner login (${roleFrom(person)}): always their own records`;
  const set = (person.role as any)?.permissions?.recordAccess;
  return set === "OWN" || set === "TEAM" || set === "ALL" ? roleFrom(person) : `${roleFrom(person)} (not set, which means all records)`;
}

// ------------------------------------------------------------------------------------------ account

async function accountOf(person: Person, row: PersonRow, lineCount: number): Promise<{ lines: ReviewLine[]; layers: AccessReview["layers"] }> {
  const tenantId = String(person.tenantId);
  const [partner, network, groups, assigned] = await Promise.all([
    person.isPartner ? getPartnerProfileByUserId(tenantId, person.id) : Promise.resolve(null),
    getWorkspaceNetworkPolicy(tenantId),
    query<{ name: string; templateId: string | null }>(
      `select g.name, g."permissionTemplateId"::text as "templateId" from "SalesGroupMember" m join "SalesGroup" g on g."tenantId" = m."tenantId" and g.id = m."groupId" where m."tenantId" = $1 and m."userId" = $2 order by g.name`,
      [tenantId, person.id],
    ),
    queryOne<{ own: string | null }>(`select "permissionTemplateId"::text as own from "User" where "tenantId" = $1 and id = $2`, [tenantId, person.id]),
  ]);
  const organization = partner?.partnerOrganizationId
    ? await queryOne<{ name: string }>(`select name from "PartnerOrganization" where "tenantId" = $1 and id = $2`, [tenantId, partner.partnerOrganizationId])
    : null;
  const block = blockOf(person);
  const line = (key: string, label: string, value: string, tone: ReviewTone, from: string, detail?: string): ReviewLine => ({ key, label, value, tone, from, detail });
  const lines: ReviewLine[] = [
    line("account", "Account", block ? (person.deletedAt ? "Removed" : person.tenantStatus === "SUSPENDED" ? "Workspace suspended" : "Switched off") : "Active", block ? "off" : "ok", "Users",
      block ? `They can't sign in: ${block}. The rest of this page is what they would get if that changed.` : undefined),
    line("role", "Role", roleName(person) ?? "No role", "info", "Users"),
    line("admin", "Workspace admin", person.isTenantAdmin ? "Yes" : "No", person.isTenantAdmin ? "ok" : "info", roleFrom(person), person.isTenantAdmin ? "Module levels and template actions never limit an admin" : undefined),
    line("partner", "Partner login", person.isPartner ? "Yes" : "No", person.isPartner ? "limited" : "info", person.isPartner ? `${roleFrom(person)} is a partner role` : roleFrom(person),
      person.isPartner ? [organization?.name ? `Partner: ${organization.name}` : null, partner?.status === "SUSPENDED" ? "The partner is suspended" : null, "Sees only their own records, never through the reporting line"].filter(Boolean).join(". ") : undefined),
    line("two-factor", "Two-factor sign-in", person.mfaEnabled ? "On" : "Off", person.mfaEnabled ? "ok" : "info", "Their own account"),
  ];
  if ((person as any).platformAdminMfaPending) lines.push(line("platform", "Platform admin", "Yes, but not in use", "limited", "Two-factor sign-in is off", "Until they turn on two-factor sign-in they are treated as an ordinary user"));
  else if (person.isPlatformAdmin) lines.push(line("platform", "Platform admin", "Yes", "ok", "Super Admin", "Can open and change every workspace"));
  if (person.mustChangePassword) lines.push(line("password", "Temporary password", "Must set a new password", "limited", "Users", "Nothing else works for them until they do"));
  if (network.enforce) {
    const exempt = !!person.isPartner && !network.applyToPartners;
    lines.push(line("networks", "Sign-in networks", exempt ? "From anywhere" : "Only from approved networks", exempt ? "info" : "limited", "Workspace switch: Sign-in networks", exempt ? "Partner logins are exempt in this workspace" : "Every request from another network is refused"));
  }
  lines.push(line("team", "Team", row.teamName ?? "No team", "info", "Users"));
  lines.push(line("manager", "Reports to", row.managerName ?? "Nobody", "info", "Users"));
  lines.push(line("line", "People below them", lineCount ? countText(lineCount, "person", "people") : "Nobody", "info", "Reporting line", lineCount && !usesHierarchy(person) ? "Not used: partner logins never see records through the reporting line" : undefined));
  if (groups.length) lines.push(line("groups", "Sales groups", groups.map((group) => group.name).join(", "), "info", "Sales groups"));

  // Where each template comes from. One that is assigned but switched off is left out by the server.
  const applied = new Set(person.permissionTemplates.map((template: any) => String(template.id)));
  const origins = (id: string) => [
    ...groups.filter((group) => group.templateId === id).map((group) => `the sales group ${group.name}`),
    ...((person.role as any)?.permissionTemplateId && String((person.role as any).permissionTemplateId) === id ? [`the role ${roleName(person) ?? ""}`.trim()] : []),
    ...(assigned?.own === id ? ["this person"] : []),
  ];
  const layers: AccessReview["layers"] = [
    { label: roleFrom(person), detail: "Module levels and which records they see" },
    ...person.permissionTemplates.map((template: any) => ({ label: `Permission template: ${template.name}`, detail: `Given to ${origins(String(template.id)).join(" and ") || "them"}` })),
  ];
  const unused = [...new Set([...groups.map((group) => group.templateId), (person.role as any)?.permissionTemplateId ? String((person.role as any).permissionTemplateId) : null, assigned?.own ?? null].filter((id): id is string => !!id && !applied.has(id)))];
  if (unused.length) {
    const names = await query<{ name: string }>(`select name from "PermissionTemplate" where "tenantId" = $1 and id::text = any($2::text[]) order by name`, [tenantId, unused]);
    for (const template of names) layers.push({ label: `Permission template: ${template.name}`, detail: "Switched off, so it changes nothing" });
  }
  return { lines, layers };
}

// ------------------------------------------------------------------------------------- the review

async function typeLists(tenantId: string) {
  const [opportunityTypes, activityTypes, customFields] = await Promise.all([
    query<TypeInfo>(`select id::text as id, name from "OpportunityType" where "tenantId" = $1 order by "order", name`, [tenantId]),
    query<TypeInfo>(`select id::text as id, name from "ActivityType" where "tenantId" = $1 order by "order", name`, [tenantId]),
    query<CustomField>(`select key, label from "FieldDefinition" where "tenantId" = $1 and "isCustom" = true and "deletedAt" is null`, [tenantId]),
  ]);
  return { opportunityTypes, activityTypes, customFields };
}

export async function reviewAccess(admin: Admin, personId: string): Promise<AccessReview> {
  const { person, row } = await loadReviewedPerson(admin, personId);
  const tenantId = String(person.tenantId);
  const layers = layersOf(person);
  const [{ opportunityTypes, activityTypes, customFields }, people, line, counts, modules, moduleStates] = await Promise.all([
    typeLists(tenantId),
    visiblePeople(person),
    reportingLineIds(person),
    recordCounts(person),
    listModulesForTenantAdmin({ id: admin.id, tenantId }).catch(() => []),
    // On or off as the server's own module checks see it (the entitlement, a trial that ran out, the platform's switch).
    getEffectiveModuleStates(tenantId).catch(() => null),
  ]);
  // `parts` is what the role and templates give; the other tabs name their source from it. What the
  // Modules tab shows also says when the workspace has the module switched off (a platform admin is
  // not held to that, as in assertModuleEnabled).
  const parts = partsOf(person, layers);
  const offName = (key: string) => (!person.isPlatformAdmin && moduleStates?.states[key] === false ? moduleStates.names[key] ?? key : null);
  const shownParts = markWorkspaceOff(parts, offName);
  const types = typesOf(person, layers, parts, opportunityTypes, activityTypes);
  const level = recordAccessLevel(person);
  const account = await accountOf(person, row, line.length);

  return {
    person: { id: person.id, name: row.name, email: row.email, roleName: roleName(person), teamName: row.teamName, managerName: row.managerName, canSignIn: !blockOf(person) },
    layers: account.layers,
    account: account.lines,
    parts: shownParts.lines,
    // The rest of what is off: modules with no line of their own above.
    workspaceOff: modules.filter((entry) => (entry.status === "DISABLED" || entry.status === "SUSPENDED") && !shownParts.shown.includes(String(entry.key))).map((entry) => String(entry.name)),
    records: {
      level,
      value: RECORD_ACCESS_WORDS[level],
      from: recordAccessFrom(person),
      teamName: row.teamName,
      lineApplies: usesHierarchy(person),
      lineCount: line.length,
      peopleCount: people ? people.size : null,
      counts,
    },
    types,
    fields: fieldsOf(person, layers, opportunityTypes, activityTypes, customFields),
    fieldNotes: fieldNotesOf(person),
    rights: markRightsOff(await rightsOf(person, layers, parts, types, opportunityTypes, activityTypes), offName),
  };
}

// --------------------------------------------------------------------- the people whose records

/** The people whose records this person sees (visiblePeople, the server's own list), a page at a time. */
export async function reviewPeople(admin: Admin, personId: string, input: { page?: number; limit?: number; search?: string | null } = {}): Promise<PeoplePage> {
  const { person, row } = await loadReviewedPerson(admin, personId);
  const limit = Math.min(100, Math.max(1, Math.trunc(Number(input.limit)) || 25));
  const page = Math.max(1, Math.trunc(Number(input.page)) || 1);
  const [people, line] = await Promise.all([visiblePeople(person), reportingLineIds(person)]);
  const below = new Set(line);
  const values: unknown[] = [person.tenantId];
  const clauses = [`u."tenantId" = $1`];
  if (people) {
    values.push([...people]);
    clauses.push(`u.id::text = any($${values.length}::text[])`);
  } else clauses.push(`u."deletedAt" is null`);
  const search = input.search?.trim();
  if (search) {
    values.push(`%${search.replace(/[\\%_]/g, (match) => `\\${match}`)}%`);
    clauses.push(`(u.name ilike $${values.length} or u.email ilike $${values.length})`);
  }
  const where = clauses.join(" and ");
  const total = await countOf(`select count(*)::int as count from "User" u where ${where}`, values);
  const rows = await query<{ id: string; name: string; email: string; teamName: string | null; status: string | null }>(
    `select u.id::text as id, coalesce(nullif(u.name, ''), u.email) as name, u.email, t.name as "teamName", u.status
     from "User" u left join "Team" t on t."tenantId" = u."tenantId" and t.id = u."teamId"
     where ${where} order by (u.id::text = $${values.length + 1}) desc, lower(coalesce(nullif(u.name, ''), u.email)), u.id limit $${values.length + 2} offset $${values.length + 3}`,
    [...values, person.id, limit, (page - 1) * limit],
  );
  // Whoever is in the server's list without being below them is there through the team: the list
  // holds nobody else (reports/people.ts).
  const why = (id: string) => id === person.id ? "Their own records"
    : below.has(id) ? "Below them in the reporting line"
    : people ? `Same team${row.teamName ? ` (${row.teamName})` : ""}` : "Their role sees all records";
  return { total, everyone: !people, people: rows.map((entry) => ({ id: entry.id, name: entry.name, email: entry.email, teamName: entry.teamName, active: (entry.status ?? "ACTIVE") === "ACTIVE", why: why(entry.id) })) };
}

// ---------------------------------------------------------------------------------------- "why"

function seeingBase(person: Person, row: PersonRow, people: Set<string> | null) {
  return { viewerName: row.name, blocked: blockOf(person), level: recordAccessLevel(person), everyone: people === null, teamName: row.teamName, lineUsed: usesHierarchy(person) };
}

/** "Can Priya see the records Rahul owns?": the rule that decides it, and what her lists really return. */
export async function whySeesPerson(admin: Admin, viewerId: string, ownerId: string): Promise<WhyAnswer> {
  const { person, row } = await loadReviewedPerson(admin, viewerId);
  const owner = await personRow(String(admin.tenantId), ownerId);
  if (!owner) throw new Error("USER_NOT_FOUND");
  const layers = layersOf(person);
  const parts = partsOf(person, layers);
  const [people, below, counts] = await Promise.all([visiblePeople(person), reportsTo(person, owner.id), recordCounts(person, owner.id)]);
  return explainSeeing({
    ...seeingBase(person, row, people),
    ownerName: owner.name,
    same: owner.id === person.id,
    inVisiblePeople: !!people?.has(owner.id),
    reportsToViewer: below,
    kinds: counts.map((count) => ({ ...count, open: listOpen(person, KINDS.find((kind) => kind.key === count.key)!.list), from: partFrom(parts, count.key) })),
  });
}

/** "Can Priya open this lead?": asked of the same list query her own request runs. */
export async function whySeesRecord(admin: Admin, viewerId: string, kind: "lead" | "opportunity", recordId: string): Promise<WhyAnswer> {
  const { person, row } = await loadReviewedPerson(admin, viewerId);
  const tenantId = String(admin.tenantId);
  const record = kind === "lead"
    ? await queryOne<{ id: string; name: string | null; ownerId: string | null; mergedIntoId: string | null; typeId: string | null }>(`select id, coalesce(nullif(name, ''), 'without a name') as name, "ownerId", "mergedIntoId", null as "typeId" from "Lead" where "tenantId" = $1 and id = $2`, [tenantId, recordId])
    : await queryOne<{ id: string; name: string | null; ownerId: string | null; mergedIntoId: string | null; typeId: string | null }>(`select id, coalesce(nullif(title, ''), 'without a title') as name, "ownerId", "mergedIntoId", "opportunityTypeId"::text as "typeId" from "Opportunity" where "tenantId" = $1 and id = $2`, [tenantId, recordId]);
  if (!record) throw new Error("RECORD_NOT_FOUND");
  const recordModule: TemplateRecordModule = kind === "lead" ? "leads" : "opportunities";
  const where = kind === "lead" ? buildLeadWhere(person as any, null) : buildOpportunityWhere(person as any, null);
  const layers = layersOf(person);
  const parts = partsOf(person, layers);
  const [seen, people, owner, type, below] = await Promise.all([
    queryOne<{ id: string }>(`select id from "${kind === "lead" ? "Lead" : "Opportunity"}" ${where.sql} and id = $${where.values.length + 1} limit 1`, [...where.values, record.id]),
    visiblePeople(person),
    record.ownerId ? personRow(tenantId, record.ownerId) : Promise.resolve(null),
    record.typeId ? queryOne<{ name: string }>(`select name from "OpportunityType" where "tenantId" = $1 and id::text = $2`, [tenantId, record.typeId]) : Promise.resolve(null),
    reportsTo(person, record.ownerId),
  ]);
  const open = listOpen(person, kind === "lead" ? "/api/leads" : "/api/opportunities");
  const visible = open && !!seen;

  // What they may do with it, by the checks its own routes make.
  const can: ReviewLine[] = [];
  if (visible) {
    for (const action of ["edit", "delete"] as const) {
      const cell = actionCell(person, layers, parts, recordModule, action, record.typeId);
      if (cell) can.push(yesNo(action, ACTION_WORDS[action], cell.allowed, cell.from));
    }
    let reassign = true;
    try {
      await assertCanChangeOwner(person, kind === "lead" ? "LEAD" : "OPPORTUNITY", [record.id]);
    } catch (error) {
      if (!(error instanceof AccessDeniedError)) throw error;
      reassign = false;
    }
    can.push(yesNo("owner", "Change the owner", reassign, reassign ? (isAdmin(person) ? adminFrom(person) : "Edit is allowed and the Owner field isn't read only") : "Needs Edit on the record and an Owner field that isn't read only or hidden"));
  }

  return explainRecord({
    ...seeingBase(person, row, people),
    kind,
    recordName: String(record.name),
    open,
    openFrom: partFrom(parts, recordModule),
    visible,
    merged: !!record.mergedIntoId,
    typeViewable: templateAllows(person, recordModule, "view", record.typeId),
    typeName: type?.name ?? null,
    ownerName: owner?.name ?? null,
    ownerIsViewer: !!record.ownerId && record.ownerId === person.id,
    ownerReportsToViewer: below,
    ownerInVisiblePeople: !!record.ownerId && !!people?.has(record.ownerId),
  }, can);
}
