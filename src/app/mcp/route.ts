import { answerMcp } from "@/lib/server/mcp/http";
import { serveMcp } from "@/lib/server/mcp/server";

export const dynamic = "force-dynamic";

// The address people add in Claude or ChatGPT (docs/crm/modules/mcp.md). Not under /api: the pass in the
// Authorization header is the only thing that counts here, and the CRM's own cookie is never read.
const answer = (request: Request) => answerMcp(request, serveMcp);

// The package answers GET and DELETE with 405; signed-out requests get the sign-in hint on every method.
export { answer as GET, answer as POST, answer as DELETE };
