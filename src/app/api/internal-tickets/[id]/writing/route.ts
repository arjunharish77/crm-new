import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { ticketErrorResponse } from "@/lib/server/internal-tickets/errors";
import { markWriting, whoIsWriting } from "@/lib/server/internal-tickets/messages";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await whoIsWriting(user, (await params).id));
  } catch (error) {
    return ticketErrorResponse(error, "Who is writing couldn't be loaded.");
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    await markWriting(user, (await params).id, await request.json().catch(() => null));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return ticketErrorResponse(error, "Who is writing couldn't be saved.");
  }
}
