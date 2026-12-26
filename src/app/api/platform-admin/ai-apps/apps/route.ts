import { saveMcpApp } from "@/lib/server/mcp/platform";
import { platformWrite } from "@/lib/server/mcp/platform-http";

/** Adds an approved AI app. */
export const POST = (request: Request) => platformWrite(request, (admin, body, context) => saveMcpApp(admin, null, body, context));
