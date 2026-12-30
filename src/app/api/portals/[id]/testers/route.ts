import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { addTester, listTesters } from "@/lib/server/portals/team";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await listTesters(user, (await params).id));
  } catch (error) {
    return portalErrorResponse(error, "The testers couldn't be loaded. Try again.");
  }
}

export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await addTester(user, (await params).id, await jsonBody(request)), { status: 201 });
  } catch (error) {
    return portalErrorResponse(error, "The tester couldn't be added. Try again.");
  }
}
