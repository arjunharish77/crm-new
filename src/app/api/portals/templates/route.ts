import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { listTemplates, saveTemplate } from "@/lib/server/portals/team";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await listTemplates(user));
  } catch (error) {
    return portalErrorResponse(error, "The templates couldn't be loaded. Try again.");
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await saveTemplate(user, await jsonBody(request, 3 * 1024 * 1024)), { status: 201 });
  } catch (error) {
    return portalErrorResponse(error, "The template couldn't be saved. Try again.");
  }
}
