import { cookies } from "next/headers";
import { LINK_COOKIE, publicRoute } from "@/lib/server/booking/http";
import { pageForVisitor } from "@/lib/server/booking/visitor";

/** What a booking page shows. */
export const GET = (request: Request, { params }: { params: Promise<{ slug: string }> }) =>
  publicRoute(request, async () => pageForVisitor((await params).slug, (await cookies()).get(LINK_COOKIE)?.value));
