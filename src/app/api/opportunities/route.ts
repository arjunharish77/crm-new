import { NextResponse } from "next/server";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import {
  createOpportunityForTenant,
  listOpportunitiesForTenantByType,
} from "@/lib/server/crm";
import { requireCurrentUser } from "@/lib/server/auth";
import { badRequest, serverError, unauthorized } from "@/lib/server/http";
import { assertTypedAction } from "@/lib/server/template-access";
import { opportunityCreate } from "@/lib/record-input";
import { route } from "@/lib/server/route";
import { opportunityQueryOf } from "./list-query";

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    await assertFeatureEnabled(user.tenantId, "opportunityEnabled", { isPlatformAdmin: user.isPlatformAdmin });
    const { searchParams } = new URL(request.url);
    const limit = Number(searchParams.get("limit") ?? "100");
    const page = Number(searchParams.get("page") ?? "1");
    const { opportunityTypeId, filters, options } = opportunityQueryOf(searchParams);
    const response = await listOpportunitiesForTenantByType(user, limit, opportunityTypeId, filters, page, options);
    return NextResponse.json(response);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") {
      return unauthorized();
    }

    return serverError("Failed to fetch opportunities", error);
  }
}

const notEnabled = (error: unknown) => (error instanceof Error && error.message.startsWith("FEATURE_DISABLED") ? badRequest("Opportunities is not enabled for this workspace") : null);

export const POST = route(
  { guard: requireCurrentUser, body: opportunityCreate, maxBytes: 1024 * 1024, once: "OPPORTUNITY_CREATE", failed: "Failed to create opportunity", onError: notEnabled },
  async ({ user, body: payload }) => {
    // Permission template actions: Create for the chosen opportunity type.
    await assertTypedAction(user, "opportunities", "create", [payload.opportunityTypeId]);
    // Created by a signed-in user in the CRM: they own it (owner decision, 16 Dec 2026).
    return createOpportunityForTenant(user, payload, { creatorOwns: true });
  },
);
