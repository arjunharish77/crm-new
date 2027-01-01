import { NextResponse } from "next/server";
import { sharedHealthSummary } from "@/lib/server/system-health";

export const dynamic = "force-dynamic";

// Public summary for Docker's health check and the deploy script (round-2 plan O5): 503 when the
// database is unreachable; Redis and the worker are reported, and "degraded" when either isn't
// well. Details (queues, heartbeats, failed jobs) are platform-admin only: /api/platform-admin/health.
// Anybody can call it, so callers share one check and a good answer is kept for two seconds (ATK-08).
export async function GET() {
  const summary = await sharedHealthSummary();
  return NextResponse.json(summary, { status: summary.database === "ok" ? 200 : 503, headers: { "Cache-Control": "no-store" } });
}
