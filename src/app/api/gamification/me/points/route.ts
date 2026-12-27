import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { levelFor, pointsEarned } from "@/lib/gamification";
import { getGamificationSettingsForTenant, getPointsSummaryForUser, listGamificationPointsLedgerForUser } from "@/lib/server/gamification";
import { listPointsReviewsForPerson } from "@/lib/server/gamification-reviews";
import { serverError, unauthorized } from "@/lib/server/http";

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const ledger = await listGamificationPointsLedgerForUser(user, user.id);
    const earned = pointsEarned(ledger as Array<{ points: number; entryType: string; triggerEvent?: string | null }>);
    const [{ balance, redeemable, waiting }, settings, reviews] = await Promise.all([getPointsSummaryForUser(user, user.id), getGamificationSettingsForTenant(user), listPointsReviewsForPerson(user)]);
    return NextResponse.json({ ledger, balance, redeemable, waiting, earned, level: levelFor(settings?.levels, earned), reviews });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to fetch points", error);
  }
}
