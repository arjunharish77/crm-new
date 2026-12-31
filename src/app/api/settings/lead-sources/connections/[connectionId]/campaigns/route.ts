import { adminRoute } from "@/lib/server/capture/http";
import { SourceError } from "@/lib/server/capture/sources";
import { campaignsOf } from "@/lib/server/capture/spend";

export const GET = (request: Request, { params }: { params: Promise<{ connectionId: string }> }) => adminRoute(request, async (user) => {
  const accountId = new URL(request.url).searchParams.get("account") ?? "";
  if (!/^[0-9-]{1,30}$/.test(accountId)) throw new SourceError("Choose the ad account first.");
  return { campaigns: await campaignsOf(user.tenantId, (await params).connectionId, accountId) };
}, { slow: true });
