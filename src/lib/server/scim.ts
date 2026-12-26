import { randomUUID, randomBytes } from "crypto";
import { appBaseUrlString } from "@/lib/app-url";
import { query, queryOne, execute, jsonbParam, type Queryable } from "@/lib/db/query";
import { createTenantScopedUser, updateTenantScopedUser } from "@/lib/server/admin";
import { AdminChangeRefusedError, keepAnAdmin } from "@/lib/server/admin-guard";
import type { UserManagementActor } from "@/lib/server/user-management-context";
import { revokeAllSessionsForUser } from "@/lib/server/sessions";
import type { CreateUnitOfWork } from "@/lib/repositories/create-unit-of-work";
import { withScimMutation, ScimMutationDeniedError } from "@/lib/server/scim-mutation";
import { createAuditLog } from "@/lib/server/crm";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import { createTeamForTenant, updateTeamForTenant, deleteTeamForTenant, addTeamMemberForTenant, removeTeamMemberForTenant } from "@/lib/server/admin-modules";

// SCIM 2.0 (RFC 7643/7644) core Users + Groups, authenticated via the existing ApiKey bearer
// system (see authenticateApiKeyRequest / the "users" module permission scope) rather than a
// separate SCIM-specific credential -- one fewer credential type for a tenant admin to manage,
// and the exact precedent /api/v1/leads already established for this app's developer-facing
// API surface. A SCIM Group maps 1:1 onto an existing Team (the closest native concept to an
// IdP group); "role/team/sales-group mapping" is the Team's own defaultRoleId/
// defaultSalesGroupId columns (migration 0073) -- adding a user to a Team via a Group PATCH
// applies that Team's configured Role/SalesGroup to the user automatically.
//
// Known, stated limitation: this app has no SSO/SAML login of its own -- only password-based
// /api/auth/login. SCIM provisions the User row (identity, profile, team/role assignment,
// active status) but does not by itself grant the provisioned user a way to actually sign in;
// an admin still needs to set a real password via the existing Users UI (or a future
// password-reset flow, which doesn't exist yet either) before they can log in directly. This is
// an honest architectural gap, not something SCIM alone can close.

export class ScimError extends Error {
  status: number;
  scimType?: string;
  constructor(status: number, message: string, scimType?: string) {
    super(message);
    this.status = status;
    this.scimType = scimType;
  }
}

export type ScimContext = { tenantId: string; actorId: string; writeActor?: UserManagementActor };

function pseudoUser(ctx: ScimContext) {
  return ctx.writeActor ?? { id: ctx.actorId, tenantId: ctx.tenantId };
}

// Existing API-key auth establishes this context. Keep the credential/source in audit
// metadata; an API-key id is not a User foreign key (reuse change-source handling).
function userManagementActor(ctx: ScimContext) {
  if (!ctx.writeActor || ctx.writeActor.tenantId !== ctx.tenantId) throw new ScimError(403, "An authenticated SCIM write actor is required");
  return ctx.writeActor;
}

async function requiredExecute(sql: string, values: unknown[], client?: Queryable) {
  if (await execute(sql, values, client) !== 1) throw new ScimError(500, "Required SCIM write was not persisted");
}

// All required writes, reconciliation log and real-user audit share this one transaction.
async function mutate<T>(ctx: ScimContext, type: "USER" | "GROUP", id: string | null, action: string, work: (unit: CreateUnitOfWork) => Promise<T>): Promise<T> {
  try {
    return await withScimMutation(ctx, async unit => {
      const result = await work(unit);
      const resourceId = id ?? (result as { id?: string } | undefined)?.id;
      if (!resourceId) throw new ScimError(500, "SCIM mutation did not return a resource");
      await createAuditLog(userManagementActor(ctx), action, `SCIM_${type}`, resourceId, null, result ?? null, null, unit.tx);
      return result;
    });
  } catch (error) {
    if (error instanceof ScimMutationDeniedError) throw new ScimError(403, error.message);
    if (error instanceof AdminChangeRefusedError) throw new ScimError(409, error.message, "mutability");
    throw error;
  }
}

async function logScimSync(
  tenantId: string,
  resourceType: "USER" | "GROUP",
  resourceId: string | null,
  action: "CREATE" | "UPDATE" | "DEACTIVATE" | "DELETE" | "MEMBERSHIP_CHANGE",
  payload: unknown,
  status: "SUCCESS" | "ERROR",
  errorMessage: string | null = null,
  client?: Queryable,
) {
  await requiredExecute(
    `insert into "ScimSyncLog" (id, "tenantId", "resourceType", "resourceId", action, payload, status, "errorMessage", "createdAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [randomUUID(), tenantId, resourceType, resourceId, action, jsonbParam(payload), status, errorMessage, new Date().toISOString()],
    client,
  );
}

// ---------------------------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------------------------

const SCIM_USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const SCIM_GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
const SCIM_LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse";

function baseUrl() {
  return appBaseUrlString();
}

function scimUserResource(row: any) {
  return {
    schemas: [SCIM_USER_SCHEMA],
    id: row.id,
    externalId: row.externalId ?? undefined,
    userName: row.email,
    name: { formatted: row.name },
    displayName: row.name,
    emails: [{ value: row.email, primary: true }],
    active: row.status === "ACTIVE",
    roles: row.roleName ? [{ value: row.roleName, primary: true }] : [],
    meta: {
      resourceType: "User",
      created: row.createdAt,
      lastModified: row.updatedAt ?? row.createdAt,
      location: `${baseUrl()}/api/scim/v2/Users/${row.id}`,
    },
  };
}

function scimGroupResource(row: any, members: Array<{ id: string; name: string }>) {
  return {
    schemas: [SCIM_GROUP_SCHEMA],
    id: row.id,
    externalId: row.externalId ?? undefined,
    displayName: row.name,
    members: members.map((m) => ({ value: m.id, display: m.name })),
    meta: {
      resourceType: "Group",
      created: row.createdAt,
      lastModified: row.updatedAt ?? row.createdAt,
      location: `${baseUrl()}/api/scim/v2/Groups/${row.id}`,
    },
  };
}

export function scimListResponse(resources: unknown[], totalResults: number, startIndex: number, itemsPerPage: number) {
  return {
    schemas: [SCIM_LIST_SCHEMA],
    totalResults,
    startIndex,
    itemsPerPage,
    Resources: resources,
  };
}

// Minimal, deliberately narrow filter support: `attr eq "value"` only, for the 3 attributes a
// real IdP (Okta/Azure AD) actually sends on every provisioning sync -- userName (their primary
// correlation key), emails.value (same value in this app, email IS the username), and
// externalId (their own id for the resource). Any other filter expression is rejected with a
// clear SCIM error rather than silently ignored, so a client relying on unsupported filter
// semantics fails loudly instead of getting a wrong, unfiltered result set.
function parseEqFilter(filter: string | null): { field: "email" | "externalId"; value: string } | null {
  if (!filter) return null;
  const match = filter.match(/^(userName|emails(?:\.value)?|externalId)\s+eq\s+"([^"]*)"$/i);
  if (!match) throw new ScimError(400, `Unsupported filter expression: ${filter}`, "invalidFilter");
  const attr = match[1].toLowerCase();
  const value = match[2];
  if (attr === "externalid") return { field: "externalId", value };
  return { field: "email", value };
}

// ---------------------------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------------------------

const USER_SELECT = `select u.id, u.email, u.name, u.status, u."externalId", u."createdAt", u."updatedAt", r.name as "roleName"
  from "User" u left join "Role" r on r.id = u."roleId" and r."tenantId" = u."tenantId"
  where u."tenantId"::text = $1 and u."deletedAt" is null`;

export async function listScimUsers(ctx: ScimContext, opts: { filter?: string | null; startIndex?: number; count?: number }) {
  const parsed = parseEqFilter(opts.filter ?? null);
  const startIndex = Math.max(1, opts.startIndex ?? 1);
  const count = Math.min(200, Math.max(1, opts.count ?? 50));

  const values: unknown[] = [ctx.tenantId];
  let clause = "";
  if (parsed) {
    values.push(parsed.value);
    clause = parsed.field === "email" ? ` and lower(u.email) = lower($${values.length})` : ` and u."externalId" = $${values.length}`;
  }

  const [rows, countRow] = await Promise.all([
    query<any>(`${USER_SELECT}${clause} order by u."createdAt" asc limit ${count} offset ${startIndex - 1}`, values),
    queryOne<{ count: string }>(`select count(*) as count from "User" u where u."tenantId"::text = $1 and u."deletedAt" is null${clause}`, values),
  ]);

  return scimListResponse(rows.map(scimUserResource), Number(countRow?.count ?? 0), startIndex, rows.length);
}

export async function getScimUserById(ctx: ScimContext, id: string, client?: Queryable) {
  const row = await queryOne<any>(`${USER_SELECT} and u.id::text = $2`, [ctx.tenantId, id], client);
  if (!row) throw new ScimError(404, "User not found");
  return scimUserResource(row);
}

// A1-3 (SEC-9): administrator roles are handed out only inside the CRM, never by an IdP key.
function assertScimAssignableRole(permissions: unknown) {
  if (isTenantAdminPermissions(permissions)) {
    throw new ScimError(403, "SCIM can't give anyone an administrator role. An admin can do that in Settings › Users.", "mutability");
  }
}

async function resolveScimRoleId(ctx: ScimContext, scimBody: any, client?: Queryable): Promise<string> {
  const requestedRoleName = Array.isArray(scimBody.roles) && scimBody.roles[0]?.value ? String(scimBody.roles[0].value) : null;
  if (requestedRoleName) {
    const role = await queryOne<{ id: string; permissions: unknown }>(`select id, permissions from "Role" where "tenantId"::text = $1 and lower(name) = lower($2) limit 1 for share`, [ctx.tenantId, requestedRoleName], client);
    if (role) {
      assertScimAssignableRole(role.permissions);
      return role.id;
    }
  }
  const tenantFeature = await queryOne<{ defaultScimRoleId: string | null; defaultRolePermissions: unknown }>(
    `select f."defaultScimRoleId", r.permissions as "defaultRolePermissions"
       from "TenantFeature" f left join "Role" r on r.id = f."defaultScimRoleId" and r."tenantId" = f."tenantId"
      where f."tenantId" = $1 limit 1`,
    [ctx.tenantId],
    client,
  );
  if (tenantFeature?.defaultScimRoleId) {
    const savedRole = (await client!.query('select permissions from "Role" where id=$1 and "tenantId"=$2 for share', [tenantFeature.defaultScimRoleId, ctx.tenantId])).rows[0];
    if (!savedRole) throw new ScimError(400, "Default SCIM role does not belong to this workspace", "invalidValue");
    assertScimAssignableRole(savedRole.permissions);
    return tenantFeature.defaultScimRoleId;
  }
  throw new ScimError(400, "No role could be resolved for this user -- send a `roles` value matching an existing Role name, or configure a default SCIM role for this workspace.", "invalidValue");
}

function scimUserNameAndEmail(scimBody: any) {
  const email = String(scimBody.userName || scimBody.emails?.[0]?.value || "").trim().toLowerCase();
  if (!email) throw new ScimError(400, "userName (or emails[0].value) is required", "invalidValue");
  const name = String(scimBody.displayName || scimBody.name?.formatted || [scimBody.name?.givenName, scimBody.name?.familyName].filter(Boolean).join(" ") || email).trim();
  return { email, name };
}

export async function createScimUser(ctx: ScimContext, scimBody: any) {
  const { email, name } = scimUserNameAndEmail(scimBody);
  return mutate(ctx, "USER", null, "CREATE", async unit => {
    const roleId = await resolveScimRoleId(ctx, scimBody, unit.tx);
    const active = scimBody.active !== false;

    let created: { id: string } | undefined;
    try {
      // IdP-provisioned users authenticate via SSO at the IdP, not this app's own password
      // login -- a random, never-communicated password is set so the row satisfies User.password
      // NOT NULL without implying a usable credential exists.
      created = (await createTenantScopedUser(ctx.tenantId, {
        name,
        email,
        password: randomBytes(24).toString("hex"),
        roleId,
        status: active ? "ACTIVE" : "INACTIVE",
      }, userManagementActor(ctx), unit)) as { id: string } | undefined;
    } catch (error) {
      if (error instanceof Error && error.message.includes("duplicate")) throw new ScimError(409, "A user with this email already exists", "uniqueness");
      throw error;
    }
    if (!created) throw new ScimError(500, "User creation failed");

    const now = new Date().toISOString();
    await requiredExecute(`update "User" set "externalId" = $1, status = $2, "updatedAt" = $3 where id = $4 and "tenantId" = $5`, [scimBody.externalId ?? null, active ? "ACTIVE" : "INACTIVE", now, created.id, ctx.tenantId], unit.tx);

    await logScimSync(ctx.tenantId, "USER", created.id, "CREATE", { email, externalId: scimBody.externalId ?? null }, "SUCCESS", null, unit.tx);
    return getScimUserById(ctx, created.id, unit.tx);
  });
}

async function applyScimUserPatch(ctx: ScimContext, id: string, patch: { name?: string; email?: string; active?: boolean; externalId?: string | null; roleId?: string }, unit: CreateUnitOfWork) {
  const existing = await queryOne<{ id: string; status: string; email: string | null; roleId: string | null; rolePermissions: unknown }>(
    `select u.id, u.status, u.email, u."roleId", r.permissions as "rolePermissions"
       from "User" u left join "Role" r on r.id = u."roleId" and r."tenantId" = u."tenantId"
      where u."tenantId"::text = $1 and u.id::text = $2 and u."deletedAt" is null for update of u`,
    [ctx.tenantId, id],
    unit.tx,
  );
  if (!existing) throw new ScimError(404, "User not found");

  // A1-3 (SEC-9): an administrator's sign-in email and role are managed in the CRM only. Their
  // email can't be changed (that plus "Forgot password" was an account takeover); a role an IdP
  // sends for them (every PUT sends one) is ignored rather than failing the whole sync.
  const currentRole = existing.roleId ? (await unit.tx.query('select permissions from "Role" where id=$1 and "tenantId"=$2 for share', [existing.roleId, ctx.tenantId])).rows[0] : null;
  if (existing.roleId && !currentRole) throw new ScimError(400, "User role does not belong to this workspace", "invalidValue");
  const targetIsAdmin = isTenantAdminPermissions(currentRole?.permissions);
  const nextEmail = patch.email === undefined ? undefined : patch.email.trim().toLowerCase();
  const emailChanges = nextEmail !== undefined && nextEmail !== String(existing.email ?? "").toLowerCase();
  if (emailChanges && targetIsAdmin) {
    throw new ScimError(403, "SCIM can't change an administrator's email. Change it in Settings › Users.", "mutability");
  }
  const roleId = targetIsAdmin ? undefined : patch.roleId;

  if (patch.name !== undefined || roleId !== undefined) {
    await updateTenantScopedUser(ctx.tenantId, id, { name: patch.name, roleId, status: patch.active === undefined ? undefined : patch.active ? "ACTIVE" : "INACTIVE" }, userManagementActor(ctx), unit);
  } else if (patch.active !== undefined) {
    await updateTenantScopedUser(ctx.tenantId, id, { status: patch.active ? "ACTIVE" : "INACTIVE" }, userManagementActor(ctx), unit);
  }
  if (emailChanges || patch.externalId !== undefined) {
    const sets: string[] = [];
    const values: unknown[] = [];
    if (emailChanges) { values.push(nextEmail); sets.push(`email = $${values.length}`); }
    if (patch.externalId !== undefined) { values.push(patch.externalId); sets.push(`"externalId" = $${values.length}`); }
    values.push(new Date().toISOString()); sets.push(`"updatedAt" = $${values.length}`);
    values.push(ctx.tenantId, id);
    await requiredExecute(`update "User" set ${sets.join(", ")} where "tenantId"::text = $${values.length - 1} and id::text = $${values.length}`, values, unit.tx);
  }
  if (emailChanges) {
    // A new address must not inherit what the old one had: signed-in devices, unused reset links
    // (which were mailed to the old address) and remembered devices all end.
    await revokeAllSessionsForUser(id, "SCIM_EMAIL_CHANGED", unit.tx, ctx.tenantId);
    await execute(`update "PasswordResetToken" set "expiresAt" = now() where "userId" = $1 and "tenantId" = $2 and "usedAt" is null and "expiresAt" > now()`, [id, ctx.tenantId], unit.tx);
    await execute(`delete from "TrustedDevice" where "userId" = $1 and "tenantId" = $2`, [id, ctx.tenantId], unit.tx);
  }

  const action = patch.active === false && existing.status === "ACTIVE" ? "DEACTIVATE" : "UPDATE";
  await logScimSync(ctx.tenantId, "USER", id, action, { ...patch, ...(targetIsAdmin && patch.roleId !== undefined ? { roleIgnoredForAdministrator: true } : {}) }, "SUCCESS", null, unit.tx);
}

export async function replaceScimUser(ctx: ScimContext, id: string, scimBody: any) {
  const { email, name } = scimUserNameAndEmail(scimBody);
  return mutate(ctx, "USER", id, "UPDATE", async unit => {
    const roleId = await resolveScimRoleId(ctx, scimBody, unit.tx).catch((error) => {
      if (error instanceof ScimError && error.status === 400) return undefined;
      throw error;
  });
  await applyScimUserPatch(ctx, id, { name, email, active: scimBody.active !== false, externalId: scimBody.externalId ?? null, roleId }, unit);
  return getScimUserById(ctx, id, unit.tx);
  });
}

// SCIM PATCH (RFC 7644 §3.5.2) operations -- supports the handful of paths a real IdP actually
// sends: `active` (deprovision/reprovision -- the operation that matters most), `userName`/
// `emails`/`emails[type eq "work"].value` (email change), `name.formatted`/`displayName`,
// `externalId`. Any other path is a silent no-op rather than a hard failure, matching SCIM's
// own tolerant-PATCH convention (an IdP sending an attribute this app doesn't model shouldn't
// break the sync for the attributes it does support).
export async function patchScimUser(ctx: ScimContext, id: string, operations: Array<{ op: string; path?: string; value?: unknown }>) {
  const patch: { name?: string; email?: string; active?: boolean; externalId?: string | null } = {};
  for (const operation of operations) {
    const op = String(operation.op ?? "").toLowerCase();
    const path = String(operation.path ?? "").toLowerCase();
    if (path === "active" || (!path && typeof (operation.value as any)?.active === "boolean")) {
      const value = path === "active" ? operation.value : (operation.value as any)?.active;
      patch.active = op === "remove" ? false : Boolean(value);
    } else if (path.startsWith("username") || path.startsWith("emails")) {
      if (op !== "remove" && typeof operation.value === "string") patch.email = operation.value.trim().toLowerCase();
    } else if (path.startsWith("name") || path === "displayname") {
      if (op !== "remove" && typeof operation.value === "string") patch.name = operation.value;
    } else if (path === "externalid") {
      patch.externalId = op === "remove" ? null : String(operation.value ?? "");
    }
  }
  return mutate(ctx, "USER", id, "UPDATE", async unit => {
    await applyScimUserPatch(ctx, id, patch, unit);
    return getScimUserById(ctx, id, unit.tx);
  });
}

export async function deleteScimUser(ctx: ScimContext, id: string) {
  return mutate(ctx, "USER", id, "DELETE", async unit => {
    const existing = await queryOne<{ id: string }>(`select id from "User" where "tenantId"::text = $1 and id::text = $2 and "deletedAt" is null for update`, [ctx.tenantId, id], unit.tx);
    if (!existing) throw new ScimError(404, "User not found");
    const now = new Date().toISOString();
    await keepAnAdmin(unit.tx, ctx.tenantId, () => requiredExecute(`update "User" set status = 'INACTIVE', "deletedAt" = $1, "deletedBy" = $2, "updatedAt" = $1 where id = $3 and "tenantId" = $4`, [now, userManagementActor(ctx).id, id, ctx.tenantId], unit.tx));
    await revokeAllSessionsForUser(id, "USER_DELETED", unit.tx, ctx.tenantId);
    await logScimSync(ctx.tenantId, "USER", id, "DELETE", null, "SUCCESS", null, unit.tx);
  });
}

// ---------------------------------------------------------------------------------------------
// Groups (-> Team)
// ---------------------------------------------------------------------------------------------

const GROUP_SELECT = `select id::text as id, name, "externalId", "createdAt", "updatedAt" from "Team" where "tenantId"::text = $1`;

async function groupMembers(tenantId: string, teamId: string, client?: Queryable) {
  return query<{ id: string; name: string }>(
    `select u.id, u.name from "TeamMember" tm join "User" u on u.id = tm."userId" and u."tenantId" = tm."tenantId" where tm."tenantId"::text = $1 and tm."teamId"::text = $2`,
    [tenantId, teamId],
    client,
  );
}

export async function listScimGroups(ctx: ScimContext, opts: { filter?: string | null; startIndex?: number; count?: number }) {
  const startIndex = Math.max(1, opts.startIndex ?? 1);
  const count = Math.min(200, Math.max(1, opts.count ?? 50));
  const displayNameMatch = opts.filter?.match(/^displayName\s+eq\s+"([^"]*)"$/i);
  if (opts.filter && !displayNameMatch) throw new ScimError(400, `Unsupported filter expression: ${opts.filter}`, "invalidFilter");

  const values: unknown[] = [ctx.tenantId];
  let clause = "";
  if (displayNameMatch) { values.push(displayNameMatch[1]); clause = ` and lower(name) = lower($${values.length})`; }

  const [rows, countRow] = await Promise.all([
    query<any>(`${GROUP_SELECT}${clause} order by "createdAt" asc limit ${count} offset ${startIndex - 1}`, values),
    queryOne<{ count: string }>(`select count(*) as count from "Team" where "tenantId"::text = $1${clause}`, values),
  ]);
  const resources = await Promise.all(rows.map(async (row) => scimGroupResource(row, await groupMembers(ctx.tenantId, row.id))));
  return scimListResponse(resources, Number(countRow?.count ?? 0), startIndex, rows.length);
}

export async function getScimGroupById(ctx: ScimContext, id: string, client?: Queryable) {
  const row = await queryOne<any>(`${GROUP_SELECT} and id::text = $2`, [ctx.tenantId, id], client);
  if (!row) throw new ScimError(404, "Group not found");
  return scimGroupResource(row, await groupMembers(ctx.tenantId, id, client));
}

// Applies the Team's own defaultRoleId/defaultSalesGroupId (if configured) to a user newly
// added to it -- the actual "role/team/sales-group mapping" mechanism: membership in an
// IdP-synced group carries real, automatic consequences in this app, not just a label.
async function applyGroupDefaults(ctx: ScimContext, teamId: string, userId: string, unit: CreateUnitOfWork) {
  const team = await queryOne<{ defaultRoleId: string | null; defaultSalesGroupId: string | null; defaultRolePermissions: unknown; memberRolePermissions: unknown }>(
    `select t."defaultRoleId", t."defaultSalesGroupId", dr.permissions as "defaultRolePermissions",
            (select r.permissions from "User" u join "Role" r on r.id = u."roleId" and r."tenantId" = u."tenantId" where u."tenantId"::text = $1 and u.id::text = $3) as "memberRolePermissions"
       from "Team" t left join "Role" dr on dr.id = t."defaultRoleId" and dr."tenantId" = t."tenantId"
      where t."tenantId"::text = $1 and t.id::text = $2`,
    [ctx.tenantId, teamId, userId],
    unit.tx,
  );
  if (!team) throw new ScimError(404, "Group not found");
  if (team.defaultRoleId) {
    const role = (await unit.tx.query('select permissions from "Role" where id=$1 and "tenantId"=$2 for share', [team.defaultRoleId, ctx.tenantId])).rows[0];
    if (!role) throw new ScimError(400, "Group role does not belong to this workspace", "invalidValue");
    team.defaultRolePermissions = role.permissions;
  }
  if (team.defaultSalesGroupId && !(await unit.tx.query('select id from "SalesGroup" where id=$1 and "tenantId"=$2 for share', [team.defaultSalesGroupId, ctx.tenantId])).rows[0]) {
    throw new ScimError(400, "Group sales mapping does not belong to this workspace", "invalidValue");
  }
  // A1-3 (SEC-9): a group never makes someone an administrator, and never changes an administrator's role.
  if (team.defaultRoleId && !isTenantAdminPermissions(team.defaultRolePermissions) && !isTenantAdminPermissions(team.memberRolePermissions)) {
    await updateTenantScopedUser(ctx.tenantId, userId, { roleId: team.defaultRoleId }, userManagementActor(ctx), unit);
  }
  if (team.defaultSalesGroupId) {
    await execute(
      `insert into "SalesGroupMember" (id, "groupId", "userId", "tenantId", role, "joinedAt")
       values ($1, $2, $3, $4, 'MEMBER', $5)
       on conflict do nothing`,
      [randomUUID(), team.defaultSalesGroupId, userId, ctx.tenantId, new Date().toISOString()],
      unit.tx,
    );
    if (!(await unit.tx.query('select id from "SalesGroupMember" where "tenantId"=$1 and "groupId"=$2 and "userId"=$3', [ctx.tenantId, team.defaultSalesGroupId, userId])).rows[0]) {
      throw new ScimError(500, "Required SCIM sales mapping was not persisted");
    }
  }
}

// Duplicate adds are idempotent; rejected membership/default writes are never success.
async function addScimMember(ctx: ScimContext, teamId: string, userId: string, unit: CreateUnitOfWork) {
  const member = (await unit.tx.query('select id,"roleId" from "User" where id=$1 and "tenantId"=$2 and "deletedAt" is null for update', [userId, ctx.tenantId])).rows[0];
  if (!member) throw new ScimError(400, "Member does not belong to this workspace", "invalidValue");
  if (member.roleId && !(await unit.tx.query('select id from "Role" where id=$1 and "tenantId"=$2 for share', [member.roleId, ctx.tenantId])).rows[0]) {
    throw new ScimError(400, "Member role does not belong to this workspace", "invalidValue");
  }
  try { await addTeamMemberForTenant(pseudoUser(ctx), teamId, { userId }, unit.tx); }
  catch (error) {
    if (!(error instanceof Error) || error.message !== "ALREADY_TEAM_MEMBER") throw error;
  }
  await applyGroupDefaults(ctx, teamId, userId, unit);
}

async function removeScimMember(ctx: ScimContext, teamId: string, userId: string, unit: CreateUnitOfWork) {
  await removeTeamMemberForTenant(pseudoUser(ctx), teamId, userId, unit.tx);
  if ((await unit.tx.query('select id from "TeamMember" where "tenantId"=$1 and "teamId"=$2 and "userId"=$3', [ctx.tenantId, teamId, userId])).rows[0]) {
    throw new ScimError(500, "Required SCIM membership removal was not persisted");
  }
}

export async function createScimGroup(ctx: ScimContext, scimBody: any) {
  const displayName = String(scimBody.displayName ?? "").trim();
  if (!displayName) throw new ScimError(400, "displayName is required", "invalidValue");

  return mutate(ctx, "GROUP", null, "CREATE", async unit => {
    const created = await createTeamForTenant(pseudoUser(ctx), { name: displayName }, unit.tx);
    if (!created?.id) throw new ScimError(500, "Group creation failed");
    await requiredExecute(`update "Team" set "externalId" = $1 where id = $2 and "tenantId" = $3`, [scimBody.externalId ?? null, created.id, ctx.tenantId], unit.tx);

    const memberIds = Array.isArray(scimBody.members) ? scimBody.members.map((m: any) => String(m.value)).filter(Boolean) : [];
    for (const userId of memberIds) {
      await addScimMember(ctx, created.id, userId, unit);
    }

    await logScimSync(ctx.tenantId, "GROUP", created.id, "CREATE", { displayName, memberCount: memberIds.length }, "SUCCESS", null, unit.tx);
    return getScimGroupById(ctx, created.id, unit.tx);
  });
}

export async function replaceScimGroup(ctx: ScimContext, id: string, scimBody: any) {
  const displayName = String(scimBody.displayName ?? "").trim();
  if (!displayName) throw new ScimError(400, "displayName is required", "invalidValue");
  return mutate(ctx, "GROUP", id, "UPDATE", async unit => {
    const existing = await queryOne<{ id: string }>(`select id from "Team" where "tenantId"::text = $1 and id::text = $2 for update`, [ctx.tenantId, id], unit.tx);
    if (!existing) throw new ScimError(404, "Group not found");

    await updateTeamForTenant(pseudoUser(ctx), id, { name: displayName }, unit.tx);
    await requiredExecute(`update "Team" set "externalId" = $1 where id = $2 and "tenantId" = $3`, [scimBody.externalId ?? null, id, ctx.tenantId], unit.tx);

    const currentMembers = await groupMembers(ctx.tenantId, id, unit.tx);
    const nextMemberIds = new Set<string>(Array.isArray(scimBody.members) ? scimBody.members.map((m: any) => String(m.value)) : []);
    const currentMemberIds = new Set(currentMembers.map((m) => m.id));
    for (const member of currentMembers) {
      if (!nextMemberIds.has(member.id)) await removeScimMember(ctx, id, member.id, unit);
    }
    for (const userId of nextMemberIds) {
      if (!currentMemberIds.has(userId)) {
        await addScimMember(ctx, id, userId, unit);
      }
    }

    await logScimSync(ctx.tenantId, "GROUP", id, "MEMBERSHIP_CHANGE", { displayName, memberCount: nextMemberIds.size }, "SUCCESS", null, unit.tx);
    return getScimGroupById(ctx, id, unit.tx);
  });
}

// SCIM PATCH for Groups -- almost always `members` add/remove in real IdP traffic (Okta/Azure
// AD push individual membership changes as PATCH, reserving PUT for a full-group edit).
export async function patchScimGroup(ctx: ScimContext, id: string, operations: Array<{ op: string; path?: string; value?: unknown }>) {
  return mutate(ctx, "GROUP", id, "UPDATE", async unit => {
    const existing = await queryOne<{ id: string }>(`select id from "Team" where "tenantId"::text = $1 and id::text = $2 for update`, [ctx.tenantId, id], unit.tx);
    if (!existing) throw new ScimError(404, "Group not found");

    let membershipChanged = false;
    for (const operation of operations) {
      const op = String(operation.op ?? "").toLowerCase();
      const path = String(operation.path ?? "").toLowerCase();
      if (path === "displayname" && op !== "remove" && typeof operation.value === "string") {
        await updateTeamForTenant(pseudoUser(ctx), id, { name: operation.value }, unit.tx);
        continue;
      }
      if (!path.startsWith("members")) continue;
      membershipChanged = true;
      const values = Array.isArray(operation.value) ? operation.value : operation.value ? [operation.value] : [];
      const userIds = values.map((v: any) => String(v.value ?? v)).filter(Boolean);
      if (op === "remove") {
        for (const userId of userIds) await removeScimMember(ctx, id, userId, unit);
      } else {
        for (const userId of userIds) {
          await addScimMember(ctx, id, userId, unit);
        }
      }
    }
    await logScimSync(ctx.tenantId, "GROUP", id, membershipChanged ? "MEMBERSHIP_CHANGE" : "UPDATE", { operations }, "SUCCESS", null, unit.tx);
    return getScimGroupById(ctx, id, unit.tx);
  });
}

export async function deleteScimGroup(ctx: ScimContext, id: string) {
  return mutate(ctx, "GROUP", id, "DELETE", async unit => {
    const existing = await queryOne<{ id: string }>(`select id from "Team" where "tenantId"::text = $1 and id::text = $2 for update`, [ctx.tenantId, id], unit.tx);
    if (!existing) throw new ScimError(404, "Group not found");
    await deleteTeamForTenant(pseudoUser(ctx), id, unit.tx);
    await logScimSync(ctx.tenantId, "GROUP", id, "DELETE", null, "SUCCESS", null, unit.tx);
  });
}

// ---------------------------------------------------------------------------------------------
// Reconciliation report
// ---------------------------------------------------------------------------------------------

export async function listScimSyncLog(tenantId: string, limit = 100) {
  return query<any>(
    `select id, "resourceType", "resourceId", action, payload, status, "errorMessage", "createdAt"
     from "ScimSyncLog" where "tenantId" = $1 order by "createdAt" desc limit $2`,
    [tenantId, Math.min(500, Math.max(1, limit))],
  );
}

// The consistency half of "reconciliation reports": every User this app believes was
// SCIM-provisioned (has an externalId), alongside whether they've had ANY sync activity in the
// last 30 days -- a user with an externalId but no recent activity likely means the IdP's
// sync job stopped running or the user was removed from scope there without a corresponding
// deprovisioning push ever arriving, worth an admin's attention either way.
export async function getScimReconciliationSummary(tenantId: string) {
  const [users, recentActivity] = await Promise.all([
    query<{ id: string; name: string; email: string; status: string; externalId: string }>(
      `select id, name, email, status, "externalId" from "User" where "tenantId"::text = $1 and "externalId" is not null and "deletedAt" is null order by name asc`,
      [tenantId],
    ),
    query<{ resourceId: string; createdAt: string }>(
      `select "resourceId", max("createdAt") as "createdAt" from "ScimSyncLog" where "tenantId" = $1 and "resourceType" = 'USER' group by "resourceId"`,
      [tenantId],
    ),
  ]);
  const lastActivityByUserId = new Map(recentActivity.map((row) => [row.resourceId, row.createdAt]));
  const staleThreshold = Date.now() - 30 * 24 * 60 * 60 * 1000;
  return users.map((user) => {
    const lastActivity = lastActivityByUserId.get(user.id) ?? null;
    return {
      ...user,
      lastActivity,
      stale: !lastActivity || new Date(lastActivity).getTime() < staleThreshold,
    };
  });
}

export async function getDefaultScimRoleId(tenantId: string) {
  const row = await queryOne<{ defaultScimRoleId: string | null }>(`select "defaultScimRoleId" from "TenantFeature" where "tenantId" = $1 limit 1`, [tenantId]);
  return row?.defaultScimRoleId ?? null;
}

export async function setDefaultScimRoleId(tenantId: string, roleId: string | null) {
  if (roleId) {
    const role = await queryOne<{ permissions: unknown }>(`select permissions from "Role" where "tenantId"::text = $1 and id::text = $2 limit 1`, [tenantId, roleId]);
    if (!role) throw new Error("SCIM_DEFAULT_ROLE_NOT_FOUND");
    if (isTenantAdminPermissions(role.permissions)) throw new Error("SCIM_DEFAULT_ROLE_IS_ADMIN");
  }
  await execute(`update "TenantFeature" set "defaultScimRoleId" = $1, "updatedAt" = $2 where "tenantId" = $3`, [roleId, new Date().toISOString(), tenantId]);
}
