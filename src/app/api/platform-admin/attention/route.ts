import { NextResponse } from "next/server";
import { requirePlatformAdmin } from "@/lib/server/auth";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { getPlatformAttention } from "@/lib/server/platform-attention";

export const dynamic = "force-dynamic";

// Super Admin › Overview, "What needs attention". Read-only.
export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request);
    return NextResponse.json(await getPlatformAttention(), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Failed to read what needs attention", error);
  }
}
