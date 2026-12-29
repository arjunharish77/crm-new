import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { ticketErrorResponse } from "@/lib/server/internal-tickets/errors";
import { assignChoices } from "@/lib/server/internal-tickets/actions";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await assignChoices(user, (await params).id));
  } catch (error) {
    return ticketErrorResponse(error, "The people couldn't be loaded.");
  }
}
