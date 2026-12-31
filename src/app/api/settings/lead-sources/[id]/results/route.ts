import { adminRoute } from "@/lib/server/capture/http";
import { saveResults, showResults } from "@/lib/server/capture/results";

type Params = { params: Promise<{ id: string }> };
const scopeOf = (value: unknown) => (value === "OTHERS" ? "OTHERS" : "SOURCE");
export const GET = (request: Request, { params }: Params) => adminRoute(request, async (user) => {
  const asked = new URL(request.url).searchParams;
  return showResults(user.tenantId, (await params).id, scopeOf(asked.get("scope")), asked.get("connection"));
});
export const PUT = (request: Request, { params }: Params) => adminRoute(request, async (user, body) => {
  const { id } = await params;
  await saveResults(user, id, body);
  return showResults(user.tenantId, id, scopeOf(body?.scope), body?.connectionId ?? null);
});
