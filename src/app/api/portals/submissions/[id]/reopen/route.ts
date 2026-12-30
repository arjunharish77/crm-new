import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { reopenSubmission, submissionForStaff } from "@/lib/server/portals/staff";

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    const { id } = await params;
    await reopenSubmission(user, id, await jsonBody(request));
    return NextResponse.json(await submissionForStaff(user, id));
  } catch (error) {
    return portalErrorResponse(error, "It couldn't be saved. Try again.");
  }
}
