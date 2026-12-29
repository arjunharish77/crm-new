// What the "Raise ticket" window needs: the categories, then for the chosen one its people and the answers it starts with.
import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { ticketErrorResponse } from "@/lib/server/internal-tickets/errors";
import { peopleToChoose, raiseCategories } from "@/lib/server/internal-tickets/categories";
import { startingAnswers } from "@/lib/server/internal-tickets/raise";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    const { searchParams } = new URL(request.url);
    const categoryId = searchParams.get("categoryId");
    if (!categoryId) return NextResponse.json({ categories: await raiseCategories(user) });
    const [people, answers] = await Promise.all([peopleToChoose(user, categoryId), startingAnswers(user, categoryId, searchParams.get("linkType"), searchParams.get("linkId"))]);
    return NextResponse.json({ people, answers });
  } catch (error) {
    return ticketErrorResponse(error, "The categories couldn't be loaded.");
  }
}
