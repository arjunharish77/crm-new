import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { caseBulkErrorResponse } from "@/lib/server/case-bulk-http";
import { changeManyCases } from "@/lib/server/cases-bulk";

/** One change on up to 100 cases: { ids, runKey, action, … }. Each is checked by itself. */
export async function POST(request: Request) {
  try {
    return NextResponse.json(await changeManyCases(await requireInternalUser(request), await request.json().catch(() => null)));
  } catch (error) {
    return caseBulkErrorResponse(error, "The cases couldn't be changed. Try again.");
  }
}
