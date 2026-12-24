import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { listLoginHistoryForUser } from "@/lib/server/sessions";
import { serverError, unauthorized } from "@/lib/server/http";

// The signed-in person's own last 20 sign-ins. Someone from support signed in as them is shown as that.
export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const rows = await listLoginHistoryForUser(user.id, 20);
    return NextResponse.json(rows.map((row: any) => ({ id: row.id, userAgent: row.userAgent, ipAddress: row.ipAddress, createdAt: row.createdAt, isImpersonation: !!row.isImpersonation })));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to fetch the sign-in history", error);
  }
}
