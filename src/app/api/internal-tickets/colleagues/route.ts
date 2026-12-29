import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { ticketErrorResponse } from "@/lib/server/internal-tickets/errors";
import { ticketColleagues } from "@/lib/server/internal-tickets/categories";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await ticketColleagues(user, new URL(request.url).searchParams.get("q")));
  } catch (error) {
    return ticketErrorResponse(error, "The list of colleagues couldn't be loaded.");
  }
}
