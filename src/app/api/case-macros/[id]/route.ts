import { caseMacroInput, deleteCaseMacroForTenant, updateCaseMacroForTenant } from "@/lib/repositories/case-macros-postgres";
import { requireTenantAdmin } from "@/lib/server/auth";
import { route } from "@/lib/server/route";

export const PATCH = route(
  { guard: requireTenantAdmin, workspace: "Tenant context required", params: ["id"], body: caseMacroInput.partial(), labels: { bodyTemplate: "Text" }, failed: "Failed to update case macro" },
  ({ user, params, body }) => updateCaseMacroForTenant(user, params.id, body),
);

export const DELETE = route({ guard: requireTenantAdmin, workspace: "Tenant context required", params: ["id"], failed: "Failed to delete case macro" }, async ({ user, params }) => {
  await deleteCaseMacroForTenant(user, params.id);
  return { success: true };
});
