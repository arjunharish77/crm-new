import { staffRoute } from "@/lib/server/booking/http";
import { bookingChoices } from "@/lib/server/booking/staff";

/** What the "Book for them" window needs to know about a lead. */
export const GET = (request: Request) => staffRoute(request, (user) => bookingChoices(user, new URL(request.url).searchParams.get("leadId") ?? ""));
