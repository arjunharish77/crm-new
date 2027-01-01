import { caseMacroInput, createCaseMacroForTenant, listCaseMacrosForTenant } from "@/lib/repositories/case-macros-postgres";
import { requireInternalUser, requireTenantAdmin } from "@/lib/server/auth";
import { route } from "@/lib/server/route";

export const GET = route({ guard: requireInternalUser, workspace: "Tenant context required", failed: "Failed to fetch case macros" }, ({ user }) => listCaseMacrosForTenant(user));

export const POST = route(
  { guard: requireTenantAdmin, workspace: "Tenant context required", body: caseMacroInput, labels: { bodyTemplate: "Text" }, failed: "Failed to create case macro" },
  ({ user, body }) => createCaseMacroForTenant(user, body),
);
