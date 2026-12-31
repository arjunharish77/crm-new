import { z } from "zod";
import { agencyRoute } from "@/lib/server/capture/agency-http";
import { SourceError } from "@/lib/server/capture/sources";
import { columnsOf } from "@/lib/server/capture/uploads";

export const POST = (request: Request, { params }: { params: Promise<{ sourceId: string }> }) => agencyRoute(request, params, async ({ source }, body) => {
  const parsed = z.object({ columns: z.array(z.string().max(200)).max(200) }).safeParse(body);
  if (!parsed.success) throw new SourceError("This file has too many columns.");
  return { columns: await columnsOf(source, parsed.data.columns) };
});
