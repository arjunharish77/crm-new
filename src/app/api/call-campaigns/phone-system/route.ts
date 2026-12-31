import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { phoneSystemForUser } from "@/lib/server/campaign-dialler";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";

// Whether this workspace's phone system starts calls: the campaign's settings and the agent's page say what that means.
export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!user.tenantId) return forbidden("Open a workspace first.");
    return NextResponse.json({ phone: await phoneSystemForUser(user) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("The phone system couldn't be checked", error);
  }
}
