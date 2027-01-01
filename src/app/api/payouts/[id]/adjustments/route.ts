import { requireTenantAdmin } from "@/lib/server/auth";
import { notFound } from "@/lib/server/http";
import { createPayoutAdjustment, payoutRefusal } from "@/lib/server/payouts";
import { route } from "@/lib/server/route";

export const POST = route(
  { guard: requireTenantAdmin, params: ["id"], body: "json", failed: "The adjustment couldn't be saved", onError: payoutRefusal },
  async ({ user, params, body }) => (await createPayoutAdjustment(user, params.id, (body ?? {}) as Parameters<typeof createPayoutAdjustment>[2])) ?? notFound("Payout not found"),
);
