import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import {
  type GamificationRedemptionInput,
  listGamificationRedemptionsForUser,
  requestGamificationRedemption,
} from "@/lib/server/gamification";
import { badRequest, serverError, unauthorized } from "@/lib/server/http";
import { route } from "@/lib/server/route";

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const redemptions = await listGamificationRedemptionsForUser(user, user.id);
    return NextResponse.json(redemptions);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to fetch redemptions", error);
  }
}

const REFUSED: Record<string, string> = {
  REDEMPTION_REWARD_NOT_FOUND: "This reward is not available",
  INSUFFICIENT_POINTS: "You do not have enough points for this reward",
  POINTS_WAITING_FOR_TARGET: "Some of your points come from a target. They can be redeemed once its week or month has ended.",
  INVALID_REDEMPTION_POINTS: "Reward points cost must be greater than zero",
};

export const POST = route(
  {
    guard: requireCurrentUser, body: "json", once: "REDEMPTION", failed: "Failed to request redemption",
    onError: (error) => (error instanceof Error && REFUSED[error.message] ? badRequest(REFUSED[error.message]) : null),
  },
  ({ user, body }) => requestGamificationRedemption(user, (body ?? {}) as GamificationRedemptionInput),
);
