import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { receiptResponse } from "@/lib/server/portals/payments/receipt-pdf";
import { staffReceipt } from "@/lib/server/portals/payments/staff";

type Params = { params: Promise<{ receiptId: string }> };
export async function GET(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return await receiptResponse(await staffReceipt(user, (await params).receiptId));
  } catch (error) {
    return portalErrorResponse(error, "The receipt couldn't be loaded. Try again.");
  }
}
