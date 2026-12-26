import { requestFailure, requestUser } from "@/lib/server/mcp/requests-http";
import { answer } from "@/lib/server/mcp/settings-http";
import { listAiChanges } from "@/lib/server/mcp/undo";

// What AI apps and agents changed (docs/crm/modules/mcp.md): this person's own, or the workspace's for an admin.
export async function GET(request: Request) {
  try {
    const user = await requestUser(request);
    return answer(await listAiChanges(user, Number(new URL(request.url).searchParams.get("page") ?? 1)));
  } catch (error) {
    return requestFailure(error, "Failed to load the AI changes");
  }
}
