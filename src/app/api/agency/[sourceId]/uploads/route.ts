import { agencyRoute } from "@/lib/server/capture/agency-http";
import { startUpload } from "@/lib/server/capture/uploads";

export const POST = (request: Request, { params }: { params: Promise<{ sourceId: string }> }) => agencyRoute(request, params, async ({ source, contact }, body) => ({ id: await startUpload(source, body, { contactId: contact.id }) }));
