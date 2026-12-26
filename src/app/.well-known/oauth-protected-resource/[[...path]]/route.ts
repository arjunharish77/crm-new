import { mcpAddress, mcpIssuer } from "@/lib/server/mcp/address";

export const dynamic = "force-dynamic";

/** Tells an AI app which sign-in protects the MCP address (RFC 9728). Public, and the same for everyone. */
export async function GET(_request: Request, { params }: { params: Promise<{ path?: string[] }> }) {
  const path = (await params).path?.join("/") ?? "";
  if (path && `/${path}` !== new URL(mcpAddress()).pathname) return Response.json({ message: "Not found" }, { status: 404 });
  return Response.json({
    resource: mcpAddress(),
    authorization_servers: [mcpIssuer()],
    bearer_methods_supported: ["header"],
    resource_name: "Unnatify CRM",
  }, { headers: { "Cache-Control": "public, max-age=300", "Access-Control-Allow-Origin": "*" } });
}
