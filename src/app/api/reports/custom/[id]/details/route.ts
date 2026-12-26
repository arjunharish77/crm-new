import { NextResponse } from "next/server";
import { updateCustomReportDetailsForTenant } from "@/lib/repositories/reports-dashboards-postgres";
import { requireCurrentUser } from "@/lib/server/auth";
import { badRequest, forbidden, notFound, serverError, unauthorized } from "@/lib/server/http";

/** A saved report's name, description and sharing, without touching what it shows. */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    const body = await request.json().catch(() => null);
    const isText = (value: unknown, most: number) => typeof value === "string" && value.length <= most;
    if (!isText(body?.name, 120) || !body.name.trim()) return badRequest("Give the report a name of up to 120 characters.");
    if (body.description != null && !isText(body.description, 300)) return badRequest("The description can have up to 300 characters.");
    if (body.isPublic !== undefined && typeof body.isPublic !== "boolean") return badRequest("Choose who can see the report.");
    const report = await updateCustomReportDetailsForTenant(user, (await params).id, { name: body.name, description: body.description ?? null, isPublic: body.isPublic });
    return report ? NextResponse.json({ id: report.id, name: report.name, description: report.description, isPublic: report.isPublic }) : notFound("Report not found");
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden("Only the report's owner or an admin can change it");
    if (error instanceof Error && error.message.startsWith("FEATURE_DISABLED")) return badRequest("Advanced Reporting is not enabled for this workspace");
    return serverError("Failed to update the report", error);
  }
}
