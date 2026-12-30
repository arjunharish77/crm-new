import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { startFill } from "@/lib/server/portals/staff-access";

/** The way to the form on the portal, to fill it in for this person: works once, for two minutes. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await startFill(user, (await params).id), { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) { return portalErrorResponse(error, "The form couldn't be opened. Try again."); }
}
