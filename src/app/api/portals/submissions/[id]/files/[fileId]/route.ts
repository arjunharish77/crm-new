import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { openStaffFile, reviewFile, submissionForStaff } from "@/lib/server/portals/staff";

type Params = { params: Promise<{ id: string; fileId: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    const { id, fileId } = await params;
    return await openStaffFile(user, id, fileId);
  } catch (error) {
    return portalErrorResponse(error, "The file couldn't be opened. Try again.");
  }
}

export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    const { id, fileId } = await params;
    await reviewFile(user, id, fileId, await jsonBody(request));
    return NextResponse.json(await submissionForStaff(user, id));
  } catch (error) {
    return portalErrorResponse(error, "It couldn't be saved. Try again.");
  }
}
