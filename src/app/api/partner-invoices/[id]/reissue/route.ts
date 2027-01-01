import { requireTenantAdmin } from "@/lib/server/auth";
import { notFound, unauthorized } from "@/lib/server/http";
import { cancelAndReissuePartnerInvoice, invoiceRefusal } from "@/lib/server/partner-invoices";
import { route } from "@/lib/server/route";

export const POST = route(
  {
    guard: requireTenantAdmin,
    params: ["id"],
    body: "json",
    failed: "The invoice couldn't be reissued",
    onError: (error) => (error instanceof Error && error.message === "FORBIDDEN" ? unauthorized("Only a tenant admin can reissue an invoice") : invoiceRefusal(error)),
  },
  async ({ user, params, body }) => (await cancelAndReissuePartnerInvoice(user, params.id, (body as { reason?: string } | null)?.reason as string)) ?? notFound("Invoice not found"),
);
