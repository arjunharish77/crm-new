import { adminRoute } from "@/lib/server/capture/http";
import { resend } from "@/lib/server/capture/results";

/** Sends what was refused or failed again: one, or all of them. */
export const POST = (request: Request, { params }: { params: Promise<{ id: string }> }) => adminRoute(request, async (user, body) => resend(user, (await params).id, body));
