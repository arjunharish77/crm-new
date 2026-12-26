import { confirmRequest } from "@/lib/server/mcp/requests";
import { requestFailure, requestPerson } from "@/lib/server/mcp/requests-http";
import { answer, readJsonObject } from "@/lib/server/mcp/settings-http";

/** Confirm, for exactly what was on the screen: `shown` is the fingerprint the open request came with. */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const person = await requestPerson(request, { write: true });
    return answer(await confirmRequest(person, (await context.params).id, (await readJsonObject(request))?.shown));
  } catch (error) {
    return requestFailure(error, "Failed to confirm the AI request");
  }
}
