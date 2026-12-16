import { NextResponse } from "next/server";
import { getLeadForTenant, updateLeadForTenant } from "@/lib/server/crm";
import { requireCurrentUser } from "@/lib/server/auth";
import { badRequest, serverError, unauthorized } from "@/lib/server/http";
import { flagAccessForUser, prepareApiFlagIntake } from "@/lib/server/contact-flag-intake";
import { assertLeadAction } from "@/lib/server/template-access";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireCurrentUser(request);
    const { id } = await params;
    const lead = await getLeadForTenant(user, id);

    if (!lead) {
      return NextResponse.json(null, { status: 404 });
    }

    return NextResponse.json(lead);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") {
      return unauthorized();
    }

    return serverError("Failed to fetch lead", error);
  }
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireCurrentUser(request);
    assertLeadAction(user, "edit");
    const { id } = await params;
    const payload = await request.json().catch(() => null);

    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return badRequest("Invalid lead update");
    }
    // A partial update only changes the fields it sends (UI/UX plan B14: "Assign to me" used to
    // resend the whole lead snapshot just to satisfy this check, overwriting newer edits). The
    // name, when sent, still can't be blank.
    if ("name" in payload && !String(payload.name ?? "").trim()) {
      return badRequest("Lead name is required");
    }

    // P3 WP-3M: optional do-not-contact flags (JSON booleans), under the user's field permissions. An update
    // only turns a flag on; turning one off is PUT /api/leads/{id}/contact-flags (it also resets the
    // person's unsubscribe), so `false` here leaves an existing flag on (reported as KEPT_ON).
    const flags = prepareApiFlagIntake(payload, flagAccessForUser(user), { source: "USER", actor: { kind: "USER", userId: user.id }, sourceRef: "api:leads" });
    if (!flags.ok) return badRequest(flags.message);

    const lead = await updateLeadForTenant(user, id, payload, flags.intake ? { contactFlags: flags.intake } : undefined);

    if (!lead) {
      return NextResponse.json(null, { status: 404 });
    }

    const contactFlagResults = flags.results();
    return NextResponse.json(contactFlagResults ? { ...lead, contactFlagResults } : lead);
  } catch (error) {
    if (error instanceof Error && error.message === "LEAD_STATUS_UNKNOWN") {
      return badRequest("Unknown lead status. Use one of the workspace's lead statuses (key or label).");
    }
    if (error instanceof Error && error.message === "UNAUTHORIZED") {
      return unauthorized();
    }

    return serverError("Failed to update lead", error);
  }
}
