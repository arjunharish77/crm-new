import { openRequest } from "@/lib/server/mcp/requests";
import { requestFailure, requestPerson } from "@/lib/server/mcp/requests-http";
import { answer } from "@/lib/server/mcp/settings-http";

/** One request with exactly what would happen, worked out now. */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    return answer(await openRequest(await requestPerson(request), (await context.params).id));
  } catch (error) {
    return requestFailure(error, "Failed to open the AI request");
  }
}
