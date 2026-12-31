import { adminRoute } from "@/lib/server/capture/http";
import { tryResults } from "@/lib/server/capture/results";

/** A test at Meta, a check at Google: an invented person, never a real one. */
export const POST = (request: Request, { params }: { params: Promise<{ id: string }> }) => adminRoute(request, async (user, body) => tryResults(user, (await params).id, body), { slow: true });
