import { redactForLog } from "@/lib/log-redaction";
import { NextResponse } from "next/server";
import { createLeadForTenant, listLeadsForTenant } from "@/lib/server/crm";
import { requireCurrentUser } from "@/lib/server/auth";
import { badRequest, conflict, serverError, unauthorized } from "@/lib/server/http";
import { flagAccessForUser, prepareApiFlagIntake } from "@/lib/server/contact-flag-intake";
import { assertLeadAction } from "@/lib/server/template-access";

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const { searchParams } = new URL(request.url);
    const page = Number(searchParams.get("page") ?? "1");
    const limit = Number(searchParams.get("limit") ?? "10");
    const filters = searchParams.get("filters");
    let parsedFilters = null;
    try {
      parsedFilters = filters ? JSON.parse(filters) : null;
    } catch {
      return badRequest("Filters must be valid JSON");
    }
    // Search and sort (UI/UX plan Phase 2): ?q= matches name, email, company and phone digits;
    // ?sort=<column>&dir=asc|desc over a fixed list of columns.
    const sortId = searchParams.get("sort");
    const response = await listLeadsForTenant(user, page, limit, parsedFilters, {
      search: searchParams.get("q"),
      sort: sortId ? { id: sortId, desc: searchParams.get("dir") !== "asc" } : null,
      // Smart Views: refuse a filter the server can't apply rather than widen the result.
      strictFilters: searchParams.get("strict") === "1",
    });
    return NextResponse.json(response);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") {
      return unauthorized();
    }

    return serverError("Failed to fetch leads", error);
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    assertLeadAction(user, "create");
    const payload = await request.json().catch(() => null);

    if (!payload?.name) {
      return badRequest("Lead name is required");
    }

    // P3 WP-3M: optional do-not-contact flags (JSON booleans), under the user's field permissions.
    const flags = prepareApiFlagIntake(payload, flagAccessForUser(user), { source: "USER", actor: { kind: "USER", userId: user.id }, sourceRef: "api:leads" });
    if (!flags.ok) return badRequest(flags.message);

    const idempotencyKey = request.headers.get("idempotency-key");
    // Created by a signed-in user in the CRM: they own it (owner decision, 16 Dec 2026).
    const lead = await createLeadForTenant(user, payload, idempotencyKey, { creatorOwns: true, ...(flags.intake ? { contactFlags: flags.intake } : {}) });
    const contactFlagResults = flags.results();
    return NextResponse.json(contactFlagResults ? { ...lead, contactFlagResults } : lead);
  } catch (error) {
    if (error instanceof Error && error.message === "LEAD_STATUS_UNKNOWN") {
      return badRequest("Unknown lead status. Use one of the workspace's lead statuses (key or label).");
    }
    if (error instanceof Error && error.message === "UNAUTHORIZED") {
      return unauthorized();
    }
    if (error instanceof Error && error.message === "IDEMPOTENCY_KEY_CONFLICT") {
      return conflict("This Idempotency-Key was already used with a different request body");
    }

    console.error("Lead create failed", redactForLog(error));
    return serverError("Failed to create lead", error);
  }
}
