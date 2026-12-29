import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { ticketErrorResponse } from "@/lib/server/internal-tickets/errors";
import { ticketFilterChoices } from "@/lib/server/internal-tickets/list";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await ticketFilterChoices(user));
  } catch (error) {
    return ticketErrorResponse(error, "The filters couldn't be loaded.");
  }
}
