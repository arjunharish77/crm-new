import { NextResponse } from "next/server";
import { getLeadListUsageForTenant } from "@/lib/server/crm";
import { requireCurrentUser } from "@/lib/server/auth";
import { serverError } from "@/lib/server/http";
import { leadListError } from "@/app/api/lead-lists/errors";

// What uses the list (campaigns, journeys, automations …), asked before it is deleted.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    const { id } = await params;
    return NextResponse.json({ usage: await getLeadListUsageForTenant(user, id) });
  } catch (error) {
    return leadListError(error) ?? serverError("Failed to read what uses a lead list", error);
  }
}
