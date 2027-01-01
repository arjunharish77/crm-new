import { requireTenantAdmin } from "@/lib/server/auth";
import { notFound } from "@/lib/server/http";
import { computePayoutsForCycle } from "@/lib/server/payouts";
import { route } from "@/lib/server/route";

export const POST = route(
  { guard: requireTenantAdmin, params: ["id"], failed: "The payouts couldn't be computed" },
  async ({ user, params }) => (await computePayoutsForCycle(user, params.id)) ?? notFound("Payout cycle not found"),
);
