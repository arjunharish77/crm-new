import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { badRequest, serverError, unauthorized } from "@/lib/server/http";
import { changeSavedFiltersForUser, getSavedFiltersForUser } from "@/lib/server/saved-filters";
import { MAX_SAVED_FILTERS } from "@/lib/saved-filters";

// The caller's own saved filters for one list (?list=leads). They only change what this person sees
// in the filter window, so no module permission is needed; the list itself checks access.
const MESSAGES: Record<string, string> = {
  SAVED_FILTER_LIST_UNKNOWN: "Choose which list the filter is for.",
  SAVED_FILTER_INVALID: "Give the filter a name and at least one condition.",
  SAVED_FILTER_NOTHING_TO_CHANGE: "Choose a filter to save or delete.",
  SAVED_FILTER_LIMIT: `You can keep up to ${MAX_SAVED_FILTERS} saved filters here. Delete one you no longer use.`,
};

function failed(action: string, error: unknown) {
  const code = error instanceof Error ? error.message : "";
  if (code === "UNAUTHORIZED") return unauthorized();
  if (MESSAGES[code]) return badRequest(MESSAGES[code]);
  return serverError(`Failed to ${action} your saved filters`, error);
}

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    return NextResponse.json({ filters: await getSavedFiltersForUser(user, new URL(request.url).searchParams.get("list")) });
  } catch (error) {
    return failed("load", error);
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    return NextResponse.json({ filters: await changeSavedFiltersForUser(user, await request.json().catch(() => null)) });
  } catch (error) {
    return failed("save", error);
  }
}
