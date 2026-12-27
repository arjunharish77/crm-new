import { badRequest, forbidden, unauthorized, userMessage } from "@/lib/server/http";
import { PRIVACY_MAX_LEADS } from "@/lib/privacy-requests";

/** The refusals the two steps of a data privacy request share, or null for anything else. */
export function privacyRequestError(error: unknown) {
  switch (error instanceof Error ? error.message : "") {
    case "UNAUTHORIZED": return unauthorized();
    case "FORBIDDEN": return forbidden();
    case "CONTACT_EMAIL_REQUIRED": return badRequest("contactEmail is required");
    case "NO_MATCHING_RECORD": return userMessage("No lead has this email address.", 404);
    case "PRIVACY_TOO_MANY_LEADS": return userMessage(`More than ${PRIVACY_MAX_LEADS} leads have this email, so it isn't one person's address. Correct the email on this person's lead first.`);
    case "PRIVACY_LEADS_NOT_CONFIRMED": return userMessage("Find the leads first, then confirm which ones to delete (leadIds). Nothing was deleted.");
    case "PRIVACY_LEADS_CHANGED": return userMessage("The leads with this email changed in the meantime. Nothing was done. Look at the list again.", 409);
    default: return null;
  }
}
