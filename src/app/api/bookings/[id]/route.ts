import { staffRoute } from "@/lib/server/booking/http";
import { changeBooking } from "@/lib/server/booking/staff";

/** Done, didn't come, moved or cancelled. */
export const POST = (request: Request, { params }: { params: Promise<{ id: string }> }) => staffRoute(request, async (user, body) => changeBooking(user, (await params).id, body));
