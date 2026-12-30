import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { checkDomainNow, makeMainDomain, removeDomain } from "@/lib/server/portals/domains";

type Params = { params: Promise<{ id: string; domainId: string }> };

export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await checkDomainNow(user, (await params).id, (await params).domainId));
  } catch (error) {
    return portalErrorResponse(error, "The web address couldn't be checked. Try again.");
  }
}

export async function PATCH(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await makeMainDomain(user, (await params).id, (await params).domainId));
  } catch (error) {
    return portalErrorResponse(error, "This couldn't be saved. Try again.");
  }
}

export async function DELETE(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await removeDomain(user, (await params).id, (await params).domainId));
  } catch (error) {
    return portalErrorResponse(error, "The web address couldn't be removed. Try again.");
  }
}
