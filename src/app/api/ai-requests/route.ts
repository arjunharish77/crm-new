import { listRequests } from "@/lib/server/mcp/requests";
import { requestFailure, requestPerson } from "@/lib/server/mcp/requests-http";
import { answer } from "@/lib/server/mcp/settings-http";

// What AI apps asked this person to confirm (docs/crm/modules/mcp.md). ?show=decided for the earlier ones.
export async function GET(request: Request) {
  try {
    const person = await requestPerson(request);
    const params = new URL(request.url).searchParams;
    return answer(await listRequests(person, params.get("show") === "decided" ? "DECIDED" : "WAITING", Number(params.get("page") ?? 1)));
  } catch (error) {
    return requestFailure(error, "Failed to load the AI requests");
  }
}
