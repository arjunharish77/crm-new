import { adminRoute } from "@/lib/server/capture/http";
import { readSource } from "@/lib/server/capture/sources";
import { addRows } from "@/lib/server/capture/uploads";

export const POST = (request: Request, { params }: { params: Promise<{ id: string; uploadId: string }> }) => adminRoute(request, async (user, body) => {
  const { id, uploadId } = await params, source = await readSource(user.tenantId, id);
  if (!source || source.archivedAt) throw new Error("SOURCE_NOT_FOUND");
  return addRows(source, uploadId, body);
}, { maxBytes: 4 * 1024 * 1024 });
