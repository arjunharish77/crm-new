import { adminRoute } from "@/lib/server/capture/http";
import { readSource } from "@/lib/server/capture/sources";
import { listUploads, startUpload, templateColumns } from "@/lib/server/capture/uploads";

type Params = { params: Promise<{ id: string }> };
export const GET = (request: Request, { params }: Params) => adminRoute(request, async (user) => {
  const source = await readSource(user.tenantId, (await params).id);
  if (!source || source.archivedAt) throw new Error("SOURCE_NOT_FOUND");
  return { uploads: await listUploads(user.tenantId, source.id, { staffNames: true }), template: await templateColumns(source) };
});
/** A file of the agency, sent in by the admin. Its rows follow in parts. */
export const POST = (request: Request, { params }: Params) => adminRoute(request, async (user, body) => {
  const source = await readSource(user.tenantId, (await params).id);
  if (!source || source.archivedAt || source.kind !== "AGENCY") throw new Error("SOURCE_NOT_FOUND");
  return { id: await startUpload(source, body, { userId: user.id }) };
});
