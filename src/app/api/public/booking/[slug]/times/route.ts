import { cookies } from "next/headers";
import { LINK_COOKIE, publicRoute } from "@/lib/server/booking/http";
import { timesForVisitor } from "@/lib/server/booking/visitor";

export const GET = (request: Request, { params }: { params: Promise<{ slug: string }> }) =>
  publicRoute(request, async () => timesForVisitor((await params).slug, new URL(request.url).searchParams.get("kind"), (await cookies()).get(LINK_COOKIE)?.value), { times: true });
