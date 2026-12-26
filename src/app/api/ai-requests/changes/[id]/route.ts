import { userMessage } from "@/lib/server/http";
import { requestFailure, requestUser } from "@/lib/server/mcp/requests-http";
import { answer } from "@/lib/server/mcp/settings-http";
import { openAiChange } from "@/lib/server/mcp/undo";

/** One AI change with what the record holds now. Someone else's reads like one that doesn't exist. */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const change = await openAiChange(await requestUser(request), (await context.params).id);
    return change ? answer(change) : userMessage("This change wasn't found.", 404);
  } catch (error) {
    return requestFailure(error, "Failed to open the AI change");
  }
}
