import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { LEADERBOARD_RANGES } from "@/lib/gamification";
import { boardTargets, getLeaderboard, getTargetBoard } from "@/lib/server/leaderboard";
import { periodOf } from "@/lib/server/targets/route";
import { forbidden, notFound, serverError, unauthorized } from "@/lib/server/http";

export async function GET(request: Request) {
  try {
    // Internal-only: partners must not see other partners, and a ranked leaderboard
    // with names is exactly that (see src/lib/server/leaderboard.ts).
    const user = await requireInternalUser(request);
    const url = new URL(request.url);
    const scope = url.searchParams.get("scope") === "TEAM" ? "TEAM" : "INDIVIDUAL";
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to");

    // Without a range the board opens with the period saved in the workspace's settings.
    const range = LEADERBOARD_RANGES.find((value) => value === url.searchParams.get("range")) ?? null;

    // By the share of a target reached, for the targets an admin put on the board.
    const targetId = url.searchParams.get("target");
    if (targetId) {
      const board = await getTargetBoard(user, { targetId, periodType: periodOf(url.searchParams.get("period")), when: url.searchParams.get("when") === "last" ? "last" : "now", scope });
      return board ? NextResponse.json({ ...board, targets: await boardTargets(user.tenantId!) }) : notFound("This target isn't on the leaderboard any more.");
    }

    const [leaderboard, targets] = await Promise.all([getLeaderboard(user, { from, to, range, scope }), user.tenantId ? boardTargets(user.tenantId) : []]);
    return NextResponse.json({ ...leaderboard, targets });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Failed to fetch leaderboard", error);
  }
}
