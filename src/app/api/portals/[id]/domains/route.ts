import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { addDomain, listDomains } from "@/lib/server/portals/domains";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await listDomains(user, (await params).id));
  } catch (error) {
    return portalErrorResponse(error, "The web addresses couldn't be loaded. Try again.");
  }
}

export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await addDomain(user, (await params).id, await jsonBody(request)), { status: 201 });
  } catch (error) {
    return portalErrorResponse(error, "The web address couldn't be added. Try again.");
  }
}
