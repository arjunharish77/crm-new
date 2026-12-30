import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { sheetForStaff } from "@/lib/server/portals/sheet";
import { sheetResponse } from "@/lib/server/portals/sheet-pdf";

/** One submission as a PDF, with what this person may see of it. */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    return await sheetResponse(await sheetForStaff(await requireInternalUser(request), (await params).id));
  } catch (error) { return portalErrorResponse(error, "The PDF couldn't be made. Try again."); }
}
