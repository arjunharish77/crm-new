import { UserError } from "@/lib/user-error";

/** What an address of the Tasks list asks for: the same for the list and for the numbers on its tabs. */
export function taskFiltersOf(searchParams: URLSearchParams, user: { id: string }) {
  const ownerId = searchParams.get("ownerId");
  // Smart Views send grouped conditions (?filters=[...]) and ?strict=1.
  let groups: unknown = undefined;
  try {
    groups = searchParams.get("filters") ? JSON.parse(String(searchParams.get("filters"))) : undefined;
  } catch {
    throw new UserError("FILTERS_UNREADABLE", "Filters must be valid JSON");
  }
  return {
    status: searchParams.get("status"),
    priority: searchParams.get("priority"),
    // "me" lets a saved link mean "whoever is signed in".
    ownerId: ownerId === "me" ? user.id : ownerId,
    leadId: searchParams.get("leadId"),
    opportunityId: searchParams.get("opportunityId"),
    activityId: searchParams.get("activityId"),
    due: searchParams.get("due") as any,
    open: searchParams.get("open") === "1",
    q: searchParams.get("q"),
    sort: searchParams.get("sort") ? { id: String(searchParams.get("sort")), desc: searchParams.get("dir") !== "asc" } : null,
    groups,
    strict: searchParams.get("strict") === "1",
  };
}
