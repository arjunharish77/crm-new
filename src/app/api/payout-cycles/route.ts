import { requireTenantAdmin } from "@/lib/server/auth";
import { userMessage } from "@/lib/server/http";
import { generateNextPayoutCycle, listPayoutCyclesForTenant } from "@/lib/server/payouts";
import { route } from "@/lib/server/route";

export const GET = route({ guard: requireTenantAdmin, failed: "The payout cycles couldn't be loaded" }, ({ user }) => listPayoutCyclesForTenant(user));

export const POST = route(
  {
    guard: requireTenantAdmin,
    failed: "The next cycle couldn't be started",
    onError: (error) => (error instanceof Error && error.message === "PAYOUT_SETTINGS_NOT_CONFIGURED" ? userMessage("Save your payout rules first, then start a cycle.") : null),
  },
  ({ user }) => generateNextPayoutCycle(user),
);
