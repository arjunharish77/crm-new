import { runWithTenantContext } from "@/lib/db/tenant-context";
import { findPublicFormTenant } from "./tenant-branding-read";

// A saved public form supplies its own scope, never a tenant ID from the visitor's payload.
export async function withPublicFormContext<T>(identifier: string, work: () => Promise<T>): Promise<T | null> {
  const form = await findPublicFormTenant(identifier);
  if (!form) return null;
  return runWithTenantContext({ tenantId: form.tenantId, userId: null, roleId: null }, work);
}
