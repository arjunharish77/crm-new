import { publicRoute } from "@/lib/server/booking/http";
import { timesToMove } from "@/lib/server/booking/visitor";

export const GET = (request: Request, { params }: { params: Promise<{ token: string }> }) => publicRoute(request, async () => timesToMove((await params).token), { times: true });
