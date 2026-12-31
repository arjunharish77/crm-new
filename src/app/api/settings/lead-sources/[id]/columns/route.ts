import { z } from "zod";
import { adminRoute } from "@/lib/server/capture/http";
import { readSource, SourceError } from "@/lib/server/capture/sources";
import { columnsOf } from "@/lib/server/capture/uploads";

export const POST = (request: Request, { params }: { params: Promise<{ id: string }> }) => adminRoute(request, async (user, body) => {
  const source = await readSource(user.tenantId, (await params).id), parsed = z.object({ columns: z.array(z.string().max(200)).max(200) }).safeParse(body);
  if (!source || source.archivedAt) throw new Error("SOURCE_NOT_FOUND");
  if (!parsed.success) throw new SourceError("This file has too many columns.");
  return { columns: await columnsOf(source, parsed.data.columns) };
});
