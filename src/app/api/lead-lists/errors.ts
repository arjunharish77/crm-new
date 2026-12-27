import { badRequest, forbidden, notFound, unauthorized, userMessage } from "@/lib/server/http";
import { LeadListInUseError } from "@/lib/repositories/lead-lists-postgres";

/** The refusals of a change to a list itself, or null for anything else. */
export function leadListError(error: unknown) {
  if (error instanceof LeadListInUseError) return userMessage(error.message, 409);
  switch (error instanceof Error ? error.message : "") {
    case "UNAUTHORIZED": return unauthorized();
    case "FORBIDDEN": return forbidden("Only the person who made the list or an admin can change it");
    case "LEAD_LIST_NOT_FOUND": return notFound("Lead list not found");
    case "LEAD_LIST_NAME_REQUIRED": return badRequest("List name is required");
    default: return null;
  }
}
