import { requireTenantAdmin } from "@/lib/server/auth";
import { notFound } from "@/lib/server/http";
import { markPayoutPaid, payoutRefusal } from "@/lib/server/payouts";
import { route } from "@/lib/server/route";

export const POST = route(
  { guard: requireTenantAdmin, params: ["id"], body: "json", failed: "The payout couldn't be marked paid", onError: payoutRefusal },
  async ({ user, params, body }) => {
    const reference = (body as { paymentReference?: unknown } | null)?.paymentReference;
    return (await markPayoutPaid(user, params.id, typeof reference === "string" ? reference : "")) ?? notFound("Payout not found");
  },
);
