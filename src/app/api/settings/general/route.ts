import { NextResponse } from "next/server";
import { requireInternalUser, requireTenantAdmin } from "@/lib/server/auth";
import {
  getGeneralSettingsForTenant,
  updateGeneralSettingsForTenant,
} from "@/lib/server/admin-modules";
import { forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const settings = await getGeneralSettingsForTenant(user);
    return NextResponse.json(settings);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Failed to fetch general settings", error);
  }
}

// Phase A, A6-1 (audit item 13a): the workspace name, time zone (calling quiet hours, reminders,
// report days) and currency are workspace settings -- admins only. GET stays open: every screen
// reads the time zone and currency.
export async function PATCH(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const body = await request.json().catch(() => null);
    const updated = await updateGeneralSettingsForTenant(user, body ?? {});
    return NextResponse.json(updated);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return userMessage("Only workspace admins can change workspace settings.", 403);
    return serverError("Failed to update general settings", error);
  }
}
