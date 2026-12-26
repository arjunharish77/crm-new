import { notFound } from "@/lib/server/http";
import { whatsAppRoute } from "@/lib/server/whatsapp/http";
import { parseWhatsAppFilters } from "@/lib/server/whatsapp/report-scope";
import { getWhatsAppReportForTenant } from "@/lib/server/whatsapp/reports";
import { isWhatsAppReportKey } from "@/lib/whatsapp/reports";

// The WhatsApp reports (owner decision W17). Whose figures a person sees is decided in
// lib/server/whatsapp/report-scope.ts; WhatsApp must be on for the workspace.
export async function GET(request: Request, { params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  return whatsAppRoute(request, "Failed to load the report", async (user) => {
    if (!isWhatsAppReportKey(key)) return notFound("Report not found");
    return getWhatsAppReportForTenant(user, key, parseWhatsAppFilters(new URL(request.url).searchParams, user.id));
  });
}
