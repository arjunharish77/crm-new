import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { interviewSetup, saveInterviewer } from "@/lib/server/portals/interviews-staff";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await interviewSetup(user, (await params).id));
  } catch (error) {
    return portalErrorResponse(error, "The interviewers couldn't be loaded. Try again.");
  }
}

export async function PUT(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await saveInterviewer(user, (await params).id, await jsonBody(request, 8192)));
  } catch (error) {
    return portalErrorResponse(error, "This couldn't be saved. Try again.");
  }
}
