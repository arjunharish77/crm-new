import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { checkConnection } from "@/lib/server/portals/payments/connections";

type Params = { params: Promise<{ connectionId: string }> };
export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await checkConnection(user, (await params).connectionId));
  } catch (error) {
    return portalErrorResponse(error, "The keys couldn't be checked. Try again.");
  }
}
