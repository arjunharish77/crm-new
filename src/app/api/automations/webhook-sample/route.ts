import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";
import { isPhoneFormat } from "@/lib/phone-formats";
import { buildAutomationWebhookPayload } from "@/lib/repositories/automations-postgres";
import { automationWebhookHeaders, automationWebhookRequest } from "@/lib/server/automation-webhook";
import { WEBHOOK_SAMPLE_RECORDS, buildSampleCurl } from "@/lib/server/webhook-samples";

// What a webhook step sends, for an example lead: the step's own payload builder and request code.
export async function POST(request: Request) {
  try {
    const user = await requireInternalUser(request);
    await assertFeatureEnabled(user.tenantId, "automationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
    const input = await request.json().catch(() => null);
    const phoneFormat = input?.phoneFormat ?? "DASHED";
    if (!isPhoneFormat(phoneFormat)) return badRequest("Select a valid phone output format.");
    const nodeData = { url: String(input?.url ?? "").trim() || "https://your-server.example.com/webhook", method: input?.method, phoneFormat };
    const entityType = "LEAD";
    const record = WEBHOOK_SAMPLE_RECORDS.LEAD_CREATED;
    const payload = await buildAutomationWebhookPayload(user, entityType, String(record.id), record, nodeData);
    const step = automationWebhookRequest(nodeData, payload, "<run-id>:<step-id>");
    const headers = automationWebhookHeaders(step);
    return NextResponse.json({ method: step.method, url: step.url, headers, body: step.body, curl: buildSampleCurl({ method: step.method, url: step.url, headers, body: step.body }) });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message.startsWith("FEATURE_DISABLED")) return badRequest("Automations is not enabled for this workspace");
    return serverError("Failed to build the webhook sample", error);
  }
}
