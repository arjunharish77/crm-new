import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { getTenantPhoneSettings } from "@/lib/server/phone";
import { serverError, unauthorized } from "@/lib/server/http";

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    return NextResponse.json(await getTenantPhoneSettings(user.tenantId));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Could not load the phone country", error);
  }
}
