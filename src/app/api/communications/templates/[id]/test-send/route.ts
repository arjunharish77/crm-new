import { requireTenantAdmin } from "@/lib/server/auth";
import { testSendTemplateVersion } from "@/lib/server/communication-template-catalogue";
import { routeId, templateErrorResponse } from "@/lib/server/communication-template-http";

// P3 WP-3B: stub. Test sends need the send pipeline (P2 WP-J) with every sending control and billing;
// until then this answers 501 TEMPLATE_TEST_SEND_UNAVAILABLE after the access and template checks.
// Nothing is sent or queued.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    return await testSendTemplateVersion(user, routeId((await params).id));
  } catch (error) {
    return templateErrorResponse(error, "Failed to send the test");
  }
}
