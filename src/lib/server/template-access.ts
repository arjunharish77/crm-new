import { query, queryOne, type Queryable } from "@/lib/db/query";
import { canUseModule } from "@/lib/module-access";
import { fieldPermissionMap } from "@/lib/server/field-permissions";
import { AccessDeniedError } from "@/lib/server/module-access-error";
import { hasTemplateActions, templateAllows, templateDeniedMessage, type TemplateAction } from "@/lib/template-actions";

// Server-side checks for permission template actions (lib/template-actions.ts), the owner change
// and notes rules (audit of 16 Dec 2026). Each throws AccessDeniedError, which every route's
// serverError turns into a 403 with the message. Admins are never limited.

type AccessUser = {
  id: string;
  tenantId: string | null;
  isTenantAdmin?: boolean | null;
  isPlatformAdmin?: boolean | null;
  role?: { permissions?: any } | string | null;
  permissionTemplates?: Array<{ permissions?: any }> | null;
};

function isAdmin(user: AccessUser) {
  return !!(user.isTenantAdmin || user.isPlatformAdmin);
}

export function assertLeadAction(user: AccessUser, action: TemplateAction) {
  if (!templateAllows(user, "leads", action)) throw new AccessDeniedError(templateDeniedMessage("leads", action), "TEMPLATE_ACTION_DENIED");
}

async function typeLabel(module: "opportunities" | "activities", tenantId: string | null, typeId: string, client?: Queryable) {
  const row = await queryOne<{ name: string | null }>(
    module === "opportunities" ? `select name from "OpportunityType" where id::text = $1 and "tenantId" = $2 limit 1` : `select name from "ActivityType" where id::text = $1 and "tenantId" = $2 limit 1`,
    [typeId, tenantId], client,
  ).catch(() => null);
  return row?.name ?? null;
}

/** The action on records of these types (an opportunity or activity type id each). */
export async function assertTypedAction(user: AccessUser, module: "opportunities" | "activities", action: TemplateAction, typeIds: Array<string | null | undefined>, client?: Queryable) {
  if (!hasTemplateActions(user)) return;
  for (const typeId of new Set(typeIds.filter((id): id is string => !!id).map(String))) {
    if (!templateAllows(user, module, action, typeId)) {
      throw new AccessDeniedError(templateDeniedMessage(module, action, await typeLabel(module, user.tenantId, typeId, client)), "TEMPLATE_ACTION_DENIED");
    }
  }
}

async function opportunityTypeIds(user: AccessUser, ids: string[], client?: Queryable) {
  if (!ids.length) return [];
  const rows = await query<{ typeId: string | null }>(`select distinct "opportunityTypeId"::text as "typeId" from "Opportunity" where "tenantId" = $1 and id = any($2::text[])`, [user.tenantId, ids], client);
  return rows.map((row) => row.typeId);
}

/** The action on these existing opportunities (checked against each one's type). `client`: inside a transaction. */
export async function assertOpportunityRecordsAction(user: AccessUser, action: TemplateAction, ids: string[], client?: Queryable) {
  if (!hasTemplateActions(user) || !ids.length) return;
  await assertTypedAction(user, "opportunities", action, await opportunityTypeIds(user, ids, client), client);
}

/** The action on an existing activity (checked against its type). */
export async function assertActivityRecordAction(user: AccessUser, action: TemplateAction, id: string) {
  if (!hasTemplateActions(user)) return;
  const row = await queryOne<{ typeId: string | null }>(`select "typeId"::text as "typeId" from "Activity" where "tenantId" = $1 and id = $2 limit 1`, [user.tenantId, id]);
  await assertTypedAction(user, "activities", action, [row?.typeId]);
}

const OWNER_DENIED = "Your access doesn't allow changing the owner of this record. Ask an admin if you need it.";

/**
 * Changing a lead's or opportunity's owner (single or bulk): the module at "Create and edit" or more,
 * the template's Edit for the records, and an Owner field that isn't read-only or hidden.
 */
export async function assertCanChangeOwner(user: AccessUser, entityType: string, ids: string[]) {
  if (isAdmin(user)) return;
  const type = String(entityType).toUpperCase();
  const recordModule = type === "OPPORTUNITY" ? "opportunities" : "leads";
  if (!canUseModule(user as any, recordModule, "write")) throw new AccessDeniedError(OWNER_DENIED, "OWNER_CHANGE_DENIED");
  if (recordModule === "leads") {
    assertLeadAction(user, "edit");
    const access = fieldPermissionMap(user as any, "leads").ownerId;
    if (access === "readonly" || access === "hidden") throw new AccessDeniedError(OWNER_DENIED, "OWNER_CHANGE_DENIED");
    return;
  }
  const typeIds = await opportunityTypeIds(user, ids);
  await assertTypedAction(user, "opportunities", "edit", typeIds);
  for (const typeId of new Set([null, ...typeIds])) {
    const access = fieldPermissionMap(user as any, "opportunities", typeId).ownerId;
    if (access === "readonly" || access === "hidden") throw new AccessDeniedError(OWNER_DENIED, "OWNER_CHANGE_DENIED");
  }
}

const NOTE_MODULE: Record<string, string> = { LEAD: "leads", OPPORTUNITY: "opportunities", ACTIVITY: "activities", TASK: "tasks" };

/** Adding, changing or deleting a note on a record needs that record's module at "Create and edit" or more. */
export function assertCanWriteNotes(user: AccessUser, entityType: string) {
  if (isAdmin(user)) return;
  const recordModule = NOTE_MODULE[String(entityType).toUpperCase()];
  if (recordModule && !canUseModule(user as any, recordModule, "write")) {
    throw new AccessDeniedError("Your role can only view this record, so you can't add or change its notes. Ask an admin if you need access.", "NOTES_READ_ONLY");
  }
}

/** Reading a record's notes (and other record-adjacent data) needs that record's module at "View only" or more. */
export function canReadRecordModule(user: AccessUser, entityType: string) {
  if (isAdmin(user)) return true;
  const recordModule = NOTE_MODULE[String(entityType).toUpperCase()];
  return !recordModule || canUseModule(user as any, recordModule, "read");
}
