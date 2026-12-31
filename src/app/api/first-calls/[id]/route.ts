import { doFirstCall } from "@/lib/server/first-call/actions";
import { firstCallRoute } from "@/lib/server/first-call/http";
import { firstCallDetail } from "@/lib/server/first-call/list";

type Context = { params: Promise<{ id: string }> };
export const GET = (request: Request, { params }: Context) => firstCallRoute(request, async (user) => firstCallDetail(user, (await params).id));
/** Accept, not now, give it to somebody, stop it. */
export const POST = (request: Request, { params }: Context) => firstCallRoute(request, async (user, body) => doFirstCall(user, (await params).id, body));
