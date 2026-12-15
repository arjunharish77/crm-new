import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";
import { listApprovedEmailTemplateVersions } from "@/lib/server/automation-engagement";

// P3 WP-3N: the approved email template versions (catalogue, WP-3B) an automation / journey "Send email"
// step may send, with their purpose (the step's category). Names, versions and subjects only.
export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    await assertFeatureEnabled(user.tenantId, "automationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
    const templates = await listApprovedEmailTemplateVersions(user as { id: string; tenantId: string | null; roleId?: string | null });
    return NextResponse.json({ templates: templates.map((row) => ({ id: row.id, name: row.name, version: Number(row.version), subject: row.subject, purpose: row.purpose, editorType: row.editorType })) });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message.startsWith("FEATURE_DISABLED")) return badRequest("Automations is not enabled for this workspace");
    return serverError("Failed to load email templates", error);
  }
}
