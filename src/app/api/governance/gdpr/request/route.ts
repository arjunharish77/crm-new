import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { createPrivacyRequestForContact } from "@/lib/server/privacy";
import { serverError } from "@/lib/server/http";
import { privacyRequestError } from "@/app/api/governance/gdpr/errors";

// `leadIds`: the leads shown by ../find and agreed to. A deletion is refused without them.
export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    const body = await request.json().catch(() => null);
    const type = body?.type ?? "EXPORT";
    if (type !== "EXPORT" && type !== "DELETE") return NextResponse.json({ message: "type must be EXPORT or DELETE" }, { status: 400 });
    const result = await createPrivacyRequestForContact(user, { contactEmail: body?.contactEmail, type, leadIds: body?.leadIds });
    return NextResponse.json({
      id: result.requestId,
      contactEmail: body.contactEmail,
      type,
      status: result.status,
      leads: result.leads,
      createdAt: new Date().toISOString(),
    });
  } catch (error) {
    return privacyRequestError(error) ?? serverError("Failed to create privacy request", error);
  }
}
