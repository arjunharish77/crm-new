import { siteErrorResponse } from "@/lib/server/portals/errors";
import { receiptResponse } from "@/lib/server/portals/payments/receipt-pdf";
import { myReceipt } from "@/lib/server/portals/payments/visitor";
import { requireSitePerson } from "@/lib/server/portals/site";

export async function GET(request: Request, { params }: { params: Promise<{ receiptId: string }> }) {
  try {
    return await receiptResponse(await myReceipt(await requireSitePerson(request), (await params).receiptId));
  } catch (error) {
    return siteErrorResponse(error);
  }
}
