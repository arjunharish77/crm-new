import { requireCurrentUser } from "@/lib/server/auth";
import { countOpportunitiesForTenant } from "@/lib/server/crm";
import { route } from "@/lib/server/route";
import { opportunityQueryOf } from "../list-query";

// The numbers on all tabs of the Opportunities page in one answer (FE-09): each is the total GET /api/opportunities
// gives for that tab. `openByType`: the open ones of each type, for the type the board opens on.
export const GET = route(
  { guard: requireCurrentUser, failed: "Failed to count opportunities" },
  ({ request, user }) => {
    const { opportunityTypeId, filters, options } = opportunityQueryOf(new URL(request.url).searchParams);
    return countOpportunitiesForTenant(user, opportunityTypeId, filters, options);
  },
);
