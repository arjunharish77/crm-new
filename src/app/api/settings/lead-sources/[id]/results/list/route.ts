import { adminRoute } from "@/lib/server/capture/http";
import { listResults } from "@/lib/server/capture/results";

/** What became of the results, page by page. */
export const GET = (request: Request, { params }: { params: Promise<{ id: string }> }) => adminRoute(request, async (user) => {
  const asked = new URL(request.url).searchParams;
  return listResults(user, (await params).id, asked.get("scope") === "OTHERS" ? "OTHERS" : "SOURCE", { connectionId: asked.get("connection"), filter: asked.get("filter"), before: asked.get("before") });
});
