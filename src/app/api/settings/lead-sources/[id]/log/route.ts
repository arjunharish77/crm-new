import { adminRoute } from "@/lib/server/capture/http";
import { sourceLog, type LogFilter } from "@/lib/server/capture/sources";

const FILTERS = new Set(["ALL", "MADE", "AGAIN", "REFUSED", "WAITING", "TEST"]);
export const GET = (request: Request, { params }: { params: Promise<{ id: string }> }) => adminRoute(request, async (user) => {
  const query = new URL(request.url).searchParams, filter = query.get("filter") ?? "ALL", before = query.get("before");
  return sourceLog(user.tenantId, (await params).id, { filter: (FILTERS.has(filter) ? filter : "ALL") as LogFilter, uploadId: query.get("uploadId"), before: before && /^\d{4}-\d\d-\d\dT[\d:.]+Z~[0-9a-f-]{36}$/.test(before) ? before : null });
});
