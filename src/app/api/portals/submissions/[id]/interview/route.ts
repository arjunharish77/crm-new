import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { bookByStaff, timesForStaff } from "@/lib/server/portals/interviews-staff";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await timesForStaff(user, (await params).id));
  } catch (error) {
    return portalErrorResponse(error, "The free times couldn't be loaded. Try again.");
  }
}

export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await bookByStaff(user, (await params).id, await jsonBody(request, 8192)), { status: 201 });
  } catch (error) {
    return portalErrorResponse(error, "The interview couldn't be booked. Try again.");
  }
}
