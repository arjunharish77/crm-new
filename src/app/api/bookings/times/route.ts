import { staffRoute } from "@/lib/server/booking/http";
import { staffTimes } from "@/lib/server/booking/staff";

/** Free times of a page, or for moving a booking, with who is free. */
export const GET = (request: Request) => staffRoute(request, (user) => staffTimes(user, new URL(request.url).searchParams));
