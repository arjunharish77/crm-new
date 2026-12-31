import { agencyRoute } from "@/lib/server/capture/agency-http";
import { addRows } from "@/lib/server/capture/uploads";

export const POST = (request: Request, { params }: { params: Promise<{ sourceId: string; uploadId: string }> }) => agencyRoute(request, params, async ({ source }, body) => addRows(source, (await params).uploadId, body), 4 * 1024 * 1024);
