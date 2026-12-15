import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { EmailSetupError, getEmailSetupForTenant } from "@/lib/server/comm-email-setup";

// Communications P2 WP-M: Settings › Messaging › Email setup, the guided checklist (Tenant Admin, read
// only). The workspace comes from the session; nothing is changed here.
export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return NextResponse.json(await getEmailSetupForTenant(user as never), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if ((error instanceof Error && error.message === "FORBIDDEN") || error instanceof EmailSetupError) return forbidden();
    return serverError("Failed to load the email setup", error);
  }
}
