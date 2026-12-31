import { cookies } from "next/headers";
import { CODE_COOKIE, LINK_COOKIE, publicRoute } from "@/lib/server/booking/http";
import { bookByVisitor } from "@/lib/server/booking/visitor";

/** Books a time. The answer is the visitor's own link to it. */
export const POST = (request: Request, { params }: { params: Promise<{ slug: string }> }) =>
  publicRoute(request, async (body, ip) => {
    const jar = await cookies();
    return bookByVisitor((await params).slug, body, { ip, link: jar.get(LINK_COOKIE)?.value, challenge: jar.get(CODE_COOKIE)?.value });
  }, { slow: "book" });
