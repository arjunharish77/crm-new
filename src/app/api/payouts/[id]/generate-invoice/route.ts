import { queryOne } from "@/lib/db/query";
import { requireCurrentUser } from "@/lib/server/auth";
import { forbidden, notFound } from "@/lib/server/http";
import { generatePartnerInvoiceForPayout, invoiceRefusal } from "@/lib/server/partner-invoices";
import { route } from "@/lib/server/route";

export const POST = route(
  { guard: requireCurrentUser, params: ["id"], failed: "The invoice couldn't be generated", onError: invoiceRefusal },
  async ({ user, params }) => {
    // Either the partner who owns this payout, or a tenant admin on their behalf.
    if (!user.isTenantAdmin && !user.isPlatformAdmin) {
      const payout = await queryOne<{ partnerId: string | null }>(`select "partnerId" from "Payout" where id = $1 and "tenantId" = $2`, [params.id, user.tenantId]);
      if (!payout || payout.partnerId !== user.id) return forbidden("You can only generate an invoice for your own payout");
    }
    return (await generatePartnerInvoiceForPayout(user, params.id)) ?? notFound("Payout not found");
  },
);
