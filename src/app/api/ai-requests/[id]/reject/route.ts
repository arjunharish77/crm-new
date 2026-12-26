import { rejectRequest } from "@/lib/server/mcp/requests";
import { requestFailure, requestPerson } from "@/lib/server/mcp/requests-http";
import { answer } from "@/lib/server/mcp/settings-http";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    await rejectRequest(await requestPerson(request, { write: true }), (await context.params).id);
    return answer({ rejected: true });
  } catch (error) {
    return requestFailure(error, "Failed to reject the AI request");
  }
}
