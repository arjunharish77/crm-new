import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { changeInterview } from "@/lib/server/portals/interviews-staff";

/** Another time, interviewer or link; cancelled; held or missed. */
export async function PATCH(request: Request, { params }: { params: Promise<{ interviewId: string }> }) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await changeInterview(user, (await params).interviewId, await jsonBody(request, 16_384)));
  } catch (error) {
    return portalErrorResponse(error, "This couldn't be saved. Try again.");
  }
}
