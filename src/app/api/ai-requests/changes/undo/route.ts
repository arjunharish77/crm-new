import { requestFailure, requestUser } from "@/lib/server/mcp/requests-http";
import { answer, readJsonObject } from "@/lib/server/mcp/settings-http";
import { undoAiChanges } from "@/lib/server/mcp/undo";

/** Undoes up to 100 AI changes as this person, and says for each one what happened. */
export async function POST(request: Request) {
  try {
    const user = await requestUser(request, { write: true });
    return answer({ results: await undoAiChanges(user, (await readJsonObject(request))?.ids) });
  } catch (error) {
    return requestFailure(error, "Failed to undo the AI changes");
  }
}
