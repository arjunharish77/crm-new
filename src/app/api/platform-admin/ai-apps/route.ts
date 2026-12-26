import { getMcpPlatformOverview } from "@/lib/server/mcp/platform";
import { platformRead } from "@/lib/server/mcp/platform-http";

/** Super Admin › AI apps: the switch, the approved apps, the highest limits and the use of each workspace. */
export const GET = (request: Request) => platformRead(request, getMcpPlatformOverview);
