import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { findPrivacyLeadsForContact } from "@/lib/server/privacy";
import { serverError } from "@/lib/server/http";
import { privacyRequestError } from "@/app/api/governance/gdpr/errors";

// The leads a data privacy request would cover. A POST, so the email stays out of addresses and logs.
export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    const body = await request.json().catch(() => null);
    return NextResponse.json({ leads: await findPrivacyLeadsForContact(user, { contactEmail: body?.contactEmail }) });
  } catch (error) {
    return privacyRequestError(error) ?? serverError("Failed to find the leads for a privacy request", error);
  }
}
