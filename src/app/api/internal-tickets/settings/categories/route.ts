import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { ticketErrorResponse } from "@/lib/server/internal-tickets/errors";
import { orderTicketCategories, saveTicketCategory } from "@/lib/server/internal-tickets/categories";

export async function POST(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await saveTicketCategory(user, null, await request.json().catch(() => null)), { status: 201 });
  } catch (error) {
    return ticketErrorResponse(error, "The category couldn't be saved. Try again.");
  }
}

export async function PUT(request: Request) {
  try {
    const user = await requireInternalUser(request);
    // { ids }: all categories in their new order.
    await orderTicketCategories(user, (await request.json().catch(() => null))?.ids);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return ticketErrorResponse(error, "The order couldn't be saved. Try again.");
  }
}
