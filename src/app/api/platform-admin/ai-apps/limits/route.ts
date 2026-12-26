import { setMcpCeilings } from "@/lib/server/mcp/platform";
import { platformWrite } from "@/lib/server/mcp/platform-http";

/** The highest limits a workspace admin may set: { limits, reason }. */
export const PUT = (request: Request) => platformWrite(request, setMcpCeilings);
