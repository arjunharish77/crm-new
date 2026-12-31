import { z } from "zod";
import { sourceSettings } from "@/lib/capture/sources";
import { adminRoute } from "@/lib/server/capture/http";
import { tryOut } from "@/lib/server/capture/intake";
import { readSource, SourceError } from "@/lib/server/capture/sources";

const input = z.object({ values: z.record(z.string().max(200), z.string().max(5000)), settings: z.unknown().optional() }).strict();
/** What would come of these values, with the settings as they stand on the screen. Nothing is saved. */
export const POST = (request: Request, { params }: { params: Promise<{ id: string }> }) => adminRoute(request, async (user, body) => {
  const parsed = input.safeParse(body), source = await readSource(user.tenantId, (await params).id);
  if (!source || source.archivedAt) throw new Error("SOURCE_NOT_FOUND");
  if (!parsed.success) throw new SourceError("Fill in at least one field.");
  const settings = parsed.data.settings === undefined ? null : sourceSettings.safeParse(parsed.data.settings);
  if (settings && !settings.success) throw new SourceError(settings.error.issues[0]?.message ?? "These settings aren't complete yet.");
  return tryOut(settings ? { ...source, settings: settings.data } : source, parsed.data.values);
});
