import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { levelFor, pointsEarned } from "@/lib/gamification";
import { getGamificationSettingsForTenant, listGamificationPointsLedgerForUser } from "@/lib/server/gamification";
import { listPointsReviewsForPerson } from "@/lib/server/gamification-reviews";
import { serverError, unauthorized } from "@/lib/server/http";

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const ledger = await listGamificationPointsLedgerForUser(user, user.id);
    const balance = ledger.reduce((sum: number, entry: any) => sum + entry.points, 0);
    const earned = pointsEarned(ledger as Array<{ points: number; entryType: string }>);
    const [settings, reviews] = await Promise.all([getGamificationSettingsForTenant(user), listPointsReviewsForPerson(user)]);
    return NextResponse.json({ ledger, balance, earned, level: levelFor(settings?.levels, earned), reviews });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to fetch points", error);
  }
}
