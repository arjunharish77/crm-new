import { activityRange } from "@/lib/security-activity";
import { listMcpActivity, readMcpActivityFilters } from "@/lib/server/mcp/activity-list";
import { answer, mcpSettingsFailure, requireMcpAdmin } from "@/lib/server/mcp/settings-http";

// Settings › AI apps and agents › Activity: one page of what AI apps and agents did here.
export async function GET(request: Request) {
  try {
    const user = await requireMcpAdmin(request);
    const params = new URL(request.url).searchParams;
    const range = activityRange({ from: params.get("from"), before: params.get("before") });
    return answer(await listMcpActivity(user.tenantId, range, readMcpActivityFilters(params), { page: params.get("page"), pageSize: params.get("limit") }));
  } catch (error) {
    return mcpSettingsFailure(error, "Failed to load the activity");
  }
}
