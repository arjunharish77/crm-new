import { redactForLog } from "@/lib/log-redaction";
import { NextResponse } from "next/server";
import { createFormForTenant, listFormsForTenant } from "@/lib/server/crm";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";
import { requireCurrentUser } from "@/lib/server/auth";

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    // ?archived=1: archived forms (restorable for 30 days).
    const forms = await listFormsForTenant(user, { archived: new URL(request.url).searchParams.get("archived") === "1" });
    return NextResponse.json(forms);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to fetch forms", error);
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const body = await request.json().catch(() => null);
    if (!body?.name) return badRequest("Form name is required");
    const form = await createFormForTenant(user, body);
    return NextResponse.json(form);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message.startsWith("FEATURE_DISABLED")) {
      return badRequest("Form Builder is not enabled for this workspace");
    }
    console.error("Form create failed", redactForLog(error));
    return serverError("Failed to create form", error);
  }
}
