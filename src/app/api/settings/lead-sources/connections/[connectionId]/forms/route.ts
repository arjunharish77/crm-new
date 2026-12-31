import { readConnection } from "@/lib/server/capture/connections";
import { adminRoute } from "@/lib/server/capture/http";
import { formsOfPage } from "@/lib/server/capture/meta";
import { SourceError } from "@/lib/server/capture/sources";

export const GET = (request: Request, { params }: { params: Promise<{ connectionId: string }> }) => adminRoute(request, async (user) => {
  const connection = await readConnection(user.tenantId, (await params).connectionId), pageId = new URL(request.url).searchParams.get("page") ?? "";
  if (!connection || connection.kind !== "META") throw new Error("CONNECTION_NOT_FOUND");
  if (!/^\d{1,30}$/.test(pageId)) throw new SourceError("Choose the page first.");
  return { forms: await formsOfPage(connection, pageId) };
}, { slow: true });
