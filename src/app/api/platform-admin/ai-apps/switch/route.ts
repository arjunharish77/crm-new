import { setMcpStopped } from "@/lib/server/mcp/platform";
import { platformWrite } from "@/lib/server/mcp/platform-http";

/** The emergency switch: { stopped, reason, confirmation: "STOP" | "START" }. */
export const POST = (request: Request) => platformWrite(request, setMcpStopped);
