import { UserError } from "@/lib/user-error";

/** What an address of the opportunities list asks for: the same for the list, the numbers on its tabs and the board. */
export function opportunityQueryOf(searchParams: URLSearchParams) {
  let filters = null;
  try {
    filters = searchParams.get("filters") ? JSON.parse(String(searchParams.get("filters"))) : null;
  } catch {
    throw new UserError("FILTERS_UNREADABLE", "Filters must be valid JSON");
  }
  // Search and sort (UI/UX plan Phase 2), as on the leads list.
  const sortId = searchParams.get("sort");
  return {
    opportunityTypeId: searchParams.get("opportunityTypeId"),
    filters,
    options: {
      search: searchParams.get("q"),
      sort: sortId ? { id: sortId, desc: searchParams.get("dir") !== "asc" } : null,
      // Smart Views: refuse a filter the server can't apply rather than widen the result.
      strictFilters: searchParams.get("strict") === "1",
    },
  };
}
