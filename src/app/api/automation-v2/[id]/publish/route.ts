import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { publishAutomationForTenant, withDraftVersion } from "@/lib/repositories/automations-postgres";
import { automationRouteError } from "@/lib/server/automation-route-errors";

// Publishes the draft as the next version: from now on it's what runs (decision 29).
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const { id } = await params;
    const body = await request.json().catch(() => null);
    const notes = typeof body?.notes === "string" ? body.notes.slice(0, 1000) : null;
    // Only what the admin saw goes live. Only the builder calls this, and it always sends the version it shows; a
    // tab opened before it did has to be reloaded.
    const expected = typeof body?.version === "string" && body.version ? body.version : "none";
    return NextResponse.json(withDraftVersion(await publishAutomationForTenant(user, id, notes, { expected })));
  } catch (error) {
    return automationRouteError(error, "Failed to publish automation");
  }
}
