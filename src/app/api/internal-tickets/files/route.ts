import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { ticketErrorResponse } from "@/lib/server/internal-tickets/errors";
import { uploadTicketFile } from "@/lib/server/internal-tickets/files";

export async function POST(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await uploadTicketFile(user, await request.json().catch(() => null)), { status: 201 });
  } catch (error) {
    return ticketErrorResponse(error, "The file couldn't be attached. Try again.");
  }
}
