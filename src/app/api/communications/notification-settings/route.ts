import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { getNotificationSettingsForTenant, NotificationSettingsError, updateNotificationSettingsForTenant } from "@/lib/server/comm-notification-settings";

// Communications P2 WP-L: the workspace's email notification rules (Tenant Admin). The workspace
// comes from the session; the body never names one.
const noStore = { "Cache-Control": "no-store" };

function errorResponse(error: unknown, fallback: string) {
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
  if (error instanceof NotificationSettingsError) {
    if (error.code === "FORBIDDEN") return forbidden();
    return NextResponse.json({ code: "INVALID_REQUEST", message: "Check the notification settings and try again.", field: error.detail ?? null }, { status: 400, headers: noStore });
  }
  return serverError(fallback, error);
}

export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return NextResponse.json(await getNotificationSettingsForTenant(user as never), { headers: noStore });
  } catch (error) {
    return errorResponse(error, "Failed to load the email notification settings");
  }
}

export async function PUT(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    let body: unknown;
    try { body = await request.json(); } catch { throw new NotificationSettingsError("INVALID_REQUEST", "body"); }
    return NextResponse.json(await updateNotificationSettingsForTenant(user as never, body), { headers: noStore });
  } catch (error) {
    return errorResponse(error, "Failed to save the email notification settings");
  }
}
