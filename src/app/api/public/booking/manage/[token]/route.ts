import { publicRoute } from "@/lib/server/booking/http";
import { bookingForVisitor, changeByVisitor } from "@/lib/server/booking/visitor";

type Params = { params: Promise<{ token: string }> };
export const GET = (request: Request, { params }: Params) => publicRoute(request, async () => bookingForVisitor((await params).token));
/** Another time, or none. */
export const POST = (request: Request, { params }: Params) =>
  publicRoute(request, async (body) => {
    const { token } = await params;
    await changeByVisitor(token, body);
    return bookingForVisitor(token);
  }, { slow: "change" });
