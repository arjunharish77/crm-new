import { NextResponse } from "next/server";
import { PEOPLE_MIN_LETTERS } from "@/lib/platform-people";
import { requirePlatformAdmin } from "@/lib/server/auth";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";
import { requireSavedPlatformAdmin } from "@/lib/server/platform-actor";
import { findPeople } from "@/lib/server/platform-people";

export async function GET(request: Request) {
  try {
    await requireSavedPlatformAdmin(await requirePlatformAdmin(request));
    const term = (new URL(request.url).searchParams.get("search") ?? "").trim().slice(0, 200);
    if (term.length < PEOPLE_MIN_LETTERS) return badRequest(`Type at least ${PEOPLE_MIN_LETTERS} letters of a name or email address.`);
    return NextResponse.json(await findPeople(term));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Failed to look for people", error);
  }
}
