import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { setTemplateApprovalStatusForTenant } from "@/lib/server/communications";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";
import { TemplateCatalogueError, assertTemplateVersionApprovable } from "@/lib/server/communication-template-catalogue";
import { templateErrorResponse } from "@/lib/server/communication-template-http";

const STATUSES = ["PENDING_APPROVAL", "APPROVED", "REJECTED"];

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    if (!STATUSES.includes(body?.status)) return badRequest(`status must be one of ${STATUSES.join(", ")}`);
    // P3 WP-3C: a block, rich-text or custom-HTML version needs its stored, rendered HTML before it
    // can be submitted or approved (rejecting stays possible). WP-3H moves this into the transition.
    if (body.status !== "REJECTED") await assertTemplateVersionApprovable(user, id);
    const template = await setTemplateApprovalStatusForTenant(user, id, body.status);
    return NextResponse.json(template);
  } catch (error) {
    if (error instanceof TemplateCatalogueError) {
      if (error.code === "TEMPLATE_NOT_FOUND") return NextResponse.json({ message: "Template not found" }, { status: 404 });
      return templateErrorResponse(error, "Failed to update communication template approval status");
    }
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message === "TEMPLATE_SELF_APPROVAL") return forbidden("You can't approve a template you wrote. Ask another admin to review it.");
    if (error instanceof Error && error.message === "TEMPLATE_APPROVAL_INVALID_TRANSITION") {
      return NextResponse.json({ message: "That status change isn't allowed: request approval for a draft, then approve or reject it. A rejected template has to be corrected and saved again first." }, { status: 409 });
    }
    if (error instanceof Error && error.message === "COMMUNICATION_TEMPLATE_NOT_FOUND") {
      return NextResponse.json({ message: "Template not found" }, { status: 404 });
    }
    return serverError("Failed to update communication template approval status", error);
  }
}
