import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { ticketErrorResponse } from "@/lib/server/internal-tickets/errors";
import { ticketSummary } from "@/lib/server/internal-tickets/list";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await ticketSummary(user));
  } catch (error) {
    return ticketErrorResponse(error, "The ticket counts couldn't be loaded.");
  }
}
