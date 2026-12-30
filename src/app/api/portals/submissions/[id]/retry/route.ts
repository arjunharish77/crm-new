import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { retrySync, submissionForStaff } from "@/lib/server/portals/staff";

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    const { id } = await params;
    await retrySync(user, id);
    return NextResponse.json(await submissionForStaff(user, id));
  } catch (error) {
    return portalErrorResponse(error, "It couldn't be tried again. Try again in a minute.");
  }
}
