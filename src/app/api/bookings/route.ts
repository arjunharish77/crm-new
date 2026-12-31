import { staffRoute } from "@/lib/server/booking/http";
import { bookForLead, listBookings } from "@/lib/server/booking/staff";

/** The bookings this person may see: their own, those of the people below them, or all. */
export const GET = (request: Request) => staffRoute(request, (user) => listBookings(user, new URL(request.url).searchParams));
/** "Book for them": a time for a lead this person can open. */
export const POST = (request: Request) => staffRoute(request, (user, body) => bookForLead(user, body));
