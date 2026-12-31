import { NextResponse } from "next/server";
import { portalErrorResponse, PortalError, portalInputError, siteErrorResponse } from "@/lib/server/portals/errors";
import { forbidden } from "@/lib/server/http";

// Refusals of booking are the same kind as those of a portal: written for whoever reads them, with the words for each box.

export { PortalError as BookingError, portalInputError as bookingInputError };
export const notOpen = () => new PortalError("This page isn't open.", 404, { code: "NOT_OPEN" });
export const TAKEN = "This time has just been taken. Choose another one.";
export const taken = () => new PortalError(TAKEN, 409, { code: "TAKEN" });
export const gone = () => new PortalError("This isn't there any more. Reload the page.", 404);

export const publicFailed = siteErrorResponse;
export function staffFailed(error: unknown): NextResponse {
  if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return forbidden("Telephony isn't turned on for this workspace.");
  return portalErrorResponse(error, "The bookings couldn't be loaded or saved");
}
/** Whether the database refused something because of this unique index. Its own error is wrapped on the way (db/query.ts). */
export const isTwice = (error: unknown, index: string) => (error as { code?: string } | null)?.code === "23505" && String((error as Error).message).includes(`"${index}"`);
