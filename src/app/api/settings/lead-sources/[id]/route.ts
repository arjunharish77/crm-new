import { z } from "zod";
import { adminRoute } from "@/lib/server/capture/http";
import { archiveSource, showSource, SourceError, updateSource } from "@/lib/server/capture/sources";
import { followPageOf } from "@/lib/server/capture/meta-setup";

type Params = { params: Promise<{ id: string }> };
export const GET = (request: Request, { params }: Params) => adminRoute(request, async (user) => showSource(user.tenantId, (await params).id));

const input = z.object({ name: z.string().max(200), isActive: z.boolean(), connectionId: z.string().max(100).nullable(), settings: z.unknown(), version: z.number().int().min(1) }).strict();
export const PUT = (request: Request, { params }: Params) => adminRoute(request, async (user, body) => {
  const { id } = await params, parsed = input.safeParse(body);
  if (!parsed.success) throw new SourceError("This source can't be saved.");
  const { version, ...rest } = parsed.data;
  await updateSource(user, id, rest, version);
  const note = rest.isActive ? await followPageOf(user.tenantId, id) : null;
  return { source: await showSource(user.tenantId, id), note };
});
export const DELETE = (request: Request, { params }: Params) => adminRoute(request, async (user) => archiveSource(user, (await params).id));
