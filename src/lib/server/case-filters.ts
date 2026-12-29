import type { CaseFilters } from "@/lib/repositories/cases-postgres";

/** The case list's filters from an address: the same for the list and for "Select all matching". */
export function caseFilters(params: URLSearchParams): CaseFilters {
  // ?sort=<column>&dir=asc|desc over a fixed list of columns, as on the leads list.
  const sort = params.get("sort");
  return {
    statusId: params.get("statusId"), priorityId: params.get("priorityId"), queueId: params.get("queueId"), ownerId: params.get("ownerId"), typeId: params.get("typeId"), teamId: params.get("teamId"),
    state: params.get("state"), createdFrom: params.get("from"), createdTo: params.get("to"), leadId: params.get("leadId"), opportunityId: params.get("opportunityId"), q: params.get("q"),
    sort: sort ? { id: sort, desc: params.get("dir") !== "asc" } : null,
    page: params.get("page") ? Number(params.get("page")) : undefined, limit: params.get("limit") ? Number(params.get("limit")) : undefined,
  };
}
