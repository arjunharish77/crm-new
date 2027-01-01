import { NextResponse } from "next/server";
import { createLeadForTenant, listLeadsForTenant } from "@/lib/server/crm";
import { requireCurrentUser } from "@/lib/server/auth";
import { badRequest, conflict, serverError, unauthorized } from "@/lib/server/http";
import { flagAccessForUser, prepareApiFlagIntake } from "@/lib/server/contact-flag-intake";
import { assertLeadAction } from "@/lib/server/template-access";
import { leadCreate } from "@/lib/record-input";
import { route } from "@/lib/server/route";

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

async function mayCreate(request: Request) {
  const user = await requireCurrentUser(request);
  assertLeadAction(user, "create");
  return user;
}

export const POST = route(
  {
    guard: mayCreate, body: leadCreate, maxBytes: 1024 * 1024, failed: "Failed to create lead",
    onError: (error) => {
      const message = error instanceof Error ? error.message : "";
      if (message === "LEAD_STATUS_UNKNOWN") return badRequest("Unknown lead status. Use one of the workspace's lead statuses (key or label).");
      if (message === "IDEMPOTENCY_KEY_CONFLICT") return conflict("This Idempotency-Key was already used with a different request body");
    },
  },
  async ({ request, user, body: payload }) => {
    // P3 WP-3M: optional do-not-contact flags (JSON booleans), under the user's field permissions.
    const flags = prepareApiFlagIntake(payload, flagAccessForUser(user), { source: "USER", actor: { kind: "USER", userId: user.id }, sourceRef: "api:leads" });
    if (!flags.ok) return badRequest(flags.message);

    // Created by a signed-in user in the CRM: they own it (owner decision, 16 Dec 2026).
    const lead = await createLeadForTenant(user, payload, request.headers.get("idempotency-key"), { creatorOwns: true, ...(flags.intake ? { contactFlags: flags.intake } : {}) });
    const contactFlagResults = flags.results();
    return contactFlagResults ? { ...lead, contactFlagResults } : lead;
  },
);
