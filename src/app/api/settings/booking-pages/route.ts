import { staffRoute } from "@/lib/server/booking/http";
import { createPage, listPages, pageChoices } from "@/lib/server/booking/pages";

const all = async (tenantId: string) => { const [pages, choices] = await Promise.all([listPages(tenantId), pageChoices(tenantId)]); return { pages, ...choices }; };
export const GET = (request: Request) => staffRoute(request, (user) => all(user.tenantId), { admin: true });
export const POST = (request: Request) => staffRoute(request, async (user, body) => ({ id: await createPage(user, body) }), { admin: true });
