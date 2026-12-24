import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { serverError, unauthorized } from "@/lib/server/http";
import { getCallReportOptions } from "@/lib/server/reports/calls";

// The outcomes, lead sources and opportunity types the call reports can be filtered by.
export async function GET(request: Request) {
  try {
    return NextResponse.json(await getCallReportOptions(await requireCurrentUser(request)));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to load the filter choices", error);
  }
}
