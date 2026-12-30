import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { createConnection, listConnections } from "@/lib/server/portals/payments/connections";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await listConnections(user));
  } catch (error) {
    return portalErrorResponse(error, "The payment connections couldn't be loaded. Try again.");
  }
}
export async function POST(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await createConnection(user, await jsonBody(request)), { status: 201 });
  } catch (error) {
    return portalErrorResponse(error, "The connection couldn't be saved. Try again.");
  }
}
