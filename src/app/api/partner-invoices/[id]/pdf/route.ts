import { requireCurrentUser } from "@/lib/server/auth";
import { recordDirectDownload } from "@/lib/server/download-audit";
import { forbidden, notFound } from "@/lib/server/http";
import { getPartnerInvoicePdfSignedUrl } from "@/lib/server/partner-invoices";
import { route } from "@/lib/server/route";

export const GET = route({ guard: requireCurrentUser, params: ["id"], failed: "The invoice couldn't be downloaded" }, async ({ user, params }) => {
  const result = await getPartnerInvoicePdfSignedUrl(user, params.id);
  if (!result) return notFound("Invoice not found");
  if (!user.isTenantAdmin && !user.isPlatformAdmin && result.partnerId !== user.id) return forbidden("You can only download your own invoices");
  if (!result.file) return notFound("Invoice file not found");

  // Shown in Settings › Security & compliance › Export activity (owner decision 10, 25 Dec 2026).
  await recordDirectDownload(user, "PARTNER_INVOICE", params.id);
  const friendlyName = (result.invoiceNumber || params.id).replace(/[^a-zA-Z0-9._-]/g, "-");
  return new Response(new Uint8Array(result.file), {
    headers: { "Content-Type": result.contentType, "Content-Disposition": `inline; filename="Invoice-${friendlyName}.pdf"` },
  });
});
