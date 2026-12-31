import { firstCallRoute } from "@/lib/server/first-call/http";
import { firstCallsOfLead } from "@/lib/server/first-call/list";

type Context = { params: Promise<{ leadId: string }> };
export const GET = (request: Request, { params }: Context) => firstCallRoute(request, async (user) => firstCallsOfLead(user, (await params).leadId));
