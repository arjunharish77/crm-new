import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { unauthorized, serverError } from "@/lib/server/http";
import { agentPanelForUser } from "@/lib/server/telephony-agent-panel";

// The view only: the panel address itself is never returned to the browser.
export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const { view } = await agentPanelForUser(user);
    return NextResponse.json(view, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    // Module off: the dock just stays hidden.
    if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return NextResponse.json({ enabled: false });
    return serverError("Failed to load the phone panel", error);
  }
}
