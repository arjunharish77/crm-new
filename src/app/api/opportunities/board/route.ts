import { requireCurrentUser } from "@/lib/server/auth";
import { getOpportunityBoardForTenant, getOpportunityBoardCardsForTenant } from "@/lib/server/crm";
import { route } from "@/lib/server/route";
import { UserError } from "@/lib/user-error";
import { opportunityQueryOf } from "../list-query";

// The board of one opportunity type (FE-21), for the same search, filters and order as the list.
//   ?opportunityTypeId=…                     every stage with its number, its amount and its first cards
//   ?opportunityTypeId=…&shown={"<stage>":75}  the same, with as many cards of a stage as are on the screen
//   ?opportunityTypeId=…&stage=…&after=…       the next cards of one stage ("none": without a stage)
export const GET = route(
  { guard: requireCurrentUser, failed: "The board couldn't be loaded" },
  ({ request, user }) => {
    const params = new URL(request.url).searchParams;
    const { opportunityTypeId, filters, options } = opportunityQueryOf(params);
    if (!opportunityTypeId) throw new UserError("BOARD_TYPE_REQUIRED", "Choose an opportunity type.");
    const stage = params.get("stage");
    if (stage) return getOpportunityBoardCardsForTenant(user, opportunityTypeId, stage, params.get("after") ?? "", filters, options);
    let shown: unknown = null;
    try { shown = JSON.parse(params.get("shown") ?? "null"); } catch { /* the first cards */ }
    return getOpportunityBoardForTenant(user, opportunityTypeId, filters, options, shown);
  },
);
