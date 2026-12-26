import { saveMcpApp } from "@/lib/server/mcp/platform";
import { platformWrite } from "@/lib/server/mcp/platform-http";

/** Changes one approved AI app, or turns it on or off. */
export async function PUT(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  return platformWrite(request, (admin, body, details) => saveMcpApp(admin, id, body, details));
}
