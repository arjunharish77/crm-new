import { staffRoute } from "@/lib/server/booking/http";
import { hostSettings, saveHost } from "@/lib/server/booking/pages";

type Params = { params: Promise<{ userId: string }> };
/** Somebody's meeting link and days off. */
export const GET = (request: Request, { params }: Params) => staffRoute(request, async (user) => hostSettings(user.tenantId, (await params).userId), { admin: true });
export const PUT = (request: Request, { params }: Params) => staffRoute(request, async (user, body) => saveHost(user, (await params).userId, body), { admin: true });
