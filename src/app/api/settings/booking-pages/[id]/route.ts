import { staffRoute } from "@/lib/server/booking/http";
import { deletePage, savePage } from "@/lib/server/booking/pages";

type Params = { params: Promise<{ id: string }> };
export const PUT = (request: Request, { params }: Params) => staffRoute(request, async (user, body) => savePage(user, (await params).id, body), { admin: true });
export const DELETE = (request: Request, { params }: Params) => staffRoute(request, async (user) => deletePage(user, (await params).id), { admin: true });
