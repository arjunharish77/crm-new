import { adminRoute } from "@/lib/server/capture/http";
import { placesFor } from "@/lib/server/capture/results";

/** Where results can go: Meta's datasets or Google's conversion actions of an ad account. */
export const GET = (request: Request, { params }: { params: Promise<{ id: string }> }) => adminRoute(request, async (user) => {
  const asked = new URL(request.url).searchParams;
  return placesFor(user.tenantId, (await params).id, asked.get("connection"), asked.get("account") ?? "");
}, { slow: true });
