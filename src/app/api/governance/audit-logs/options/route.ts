import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { listAuditLogOptions } from "@/lib/server/audit-log-list";
import { serverError, unauthorized } from "@/lib/server/http";

// The audit log's pick lists. Someone who isn't an admin gets only the actions and record types of
// their own entries, and no list of people (the same rule as the log itself).
export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    return NextResponse.json(await listAuditLogOptions(user));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to load the audit log filters", error);
  }
}
