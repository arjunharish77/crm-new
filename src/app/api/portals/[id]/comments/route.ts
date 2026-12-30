import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { addComment, listComments } from "@/lib/server/portals/team";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await listComments(user, (await params).id));
  } catch (error) {
    return portalErrorResponse(error, "The remarks couldn't be loaded. Try again.");
  }
}

export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await addComment(user, (await params).id, await jsonBody(request)), { status: 201 });
  } catch (error) {
    return portalErrorResponse(error, "This couldn't be saved. Try again.");
  }
}
