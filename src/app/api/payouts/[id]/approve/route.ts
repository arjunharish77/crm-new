import { requireTenantAdmin } from "@/lib/server/auth";
import { notFound } from "@/lib/server/http";
import { approvePayout, payoutRefusal } from "@/lib/server/payouts";
import { route } from "@/lib/server/route";

export const POST = route(
  { guard: requireTenantAdmin, params: ["id"], failed: "The payout couldn't be approved", onError: payoutRefusal },
  async ({ user, params }) => (await approvePayout(user, params.id)) ?? notFound("Payout not found"),
);
