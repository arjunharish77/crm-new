import { AccessDeniedError } from "@/lib/server/module-access-error";
import { requireTenantAdmin } from "@/lib/server/auth";
import { fieldPermissionMap } from "@/lib/server/field-permissions";

/** Settings › Sources: whoever may change fields, unless the Source field is hidden from them. */
export async function sourcesAdmin(request: Request) {
  const user = await requireTenantAdmin(request);
  if (fieldPermissionMap(user as never, "leads").source === "hidden") throw new AccessDeniedError("The Source of leads is hidden from you.", "SOURCE_HIDDEN");
  return user;
}
