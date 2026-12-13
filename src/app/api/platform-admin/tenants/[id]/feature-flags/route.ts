import { NextResponse } from "next/server";
import { getTenantFeatureFlags, updateTenantFeatureFlags } from "@/lib/server/admin";
import { requirePlatformAdmin } from "@/lib/server/auth";
import { applyTenantModuleStatus, ModuleDependencyError, withPlatformModuleTransaction } from "@/lib/server/module-entitlements";
import { MODULE_FEATURE_KEYS } from "@/lib/tenant-provisioning";
import { writePlatformAuditRow } from "@/lib/server/platform-audit";
import { badRequest, forbidden, moduleDependencyConflict, serverError, unauthorized } from "@/lib/server/http";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const admin = await requirePlatformAdmin(request);
    const { id } = await params;
    const flags = await withPlatformModuleTransaction(admin, id, tx => getTenantFeatureFlags(id, tx));
    return NextResponse.json(flags);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Failed to fetch feature flags", error);
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const admin = await requirePlatformAdmin(request);
    const { id } = await params;
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return badRequest("Feature flags payload is required");
    }
    // Six flags became modules (decision 15). Setting one here switches the module instead, with
    // the module's dependency checks and audit; only the remaining flags are stored as flags.
    const flags = await withPlatformModuleTransaction(admin, id, async tx => {
      const before = await getTenantFeatureFlags(id, tx);
      const patch = { ...(body as Record<string, unknown>) };
      const modulesChanged: Record<string, string> = {};
      for (const [moduleKey, flag] of Object.entries(MODULE_FEATURE_KEYS)) {
        if (typeof patch[flag] !== "boolean") continue;
        await applyTenantModuleStatus(tx, admin.id, id, moduleKey, patch[flag] ? "ENABLED" : "DISABLED", "Changed through the feature flags API");
        modulesChanged[moduleKey] = patch[flag] ? "ENABLED" : "DISABLED";
        delete patch[flag];
      }
      const after = Object.keys(patch).length ? await updateTenantFeatureFlags(id, patch, tx) : await getTenantFeatureFlags(id, tx);
      // B21: the platform audit row joins the module transaction.
      await writePlatformAuditRow(tx, {
        actor: { kind: "PLATFORM_ADMIN", userId: admin.id }, action: "TENANT_FEATURE_FLAGS_CHANGED",
        target: { type: "TENANT_FEATURES", id, tenantId: id },
        before, after: { ...after, modulesChanged }, channel: "HTTP",
      });
      return after;
    });
    return NextResponse.json(flags);
  } catch (error) {
    if (error instanceof ModuleDependencyError) return moduleDependencyConflict(error.explanation);
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Failed to update feature flags", error);
  }
}
