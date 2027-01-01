import { NextResponse } from "next/server";
import { captureAnswer, captureStatus } from "@/lib/server/capture/answer";
import { buildApiKeyWriteActor, ApiKeyAuthenticationError, runApiKeyRequest, hasApiKeyPermission } from "@/lib/server/api-keys";
import { combinedCreate, createApiRecords, validIdempotencyKey } from "@/lib/server/create-records";
import { apiKeyAuthErrorResponse, badRequest, forbidden, serverError } from "@/lib/server/http";
import { API_RECORD_BODY_BYTES, readAtMost, tooLargeResponse } from "@/lib/server/read-at-most";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { apiKeyFlagAccess } from "@/lib/contact-flag-intake";
import { prepareApiFlagIntake } from "@/lib/server/contact-flag-intake";
export async function POST(request:Request) {
 try {
  const rawBody = await readAtMost(request, API_RECORD_BODY_BYTES);
  if (rawBody === null) return tooLargeResponse();
  return await runApiKeyRequest(request,{method:"POST",path:new URL(request.url).pathname,rawBody}, async ({ apiKey, tenantId }) => {
    if(!hasApiKeyPermission(apiKey.permissions,"leads","create") || !hasApiKeyPermission(apiKey.permissions,"opportunities","create"))return forbidden("This API key needs create permission for both Leads and Opportunities");
    await assertFeatureEnabled(tenantId, "opportunityEnabled");
    const input=combinedCreate.safeParse(JSON.parse(rawBody));
    if(!input.success)return badRequest(input.error.issues[0].message);
    const key=request.headers.get("idempotency-key");
    if(!key || !validIdempotencyKey(key))return badRequest("An Idempotency-Key of 1–200 printable characters is required");
    const actor={...(await buildApiKeyWriteActor(apiKey,tenantId)),newOptions:[]};
    // P3 WP-3M: the lead's do-not-contact flags, scoped by the key (apiKeyFlagAccess).
    const flags=prepareApiFlagIntake(input.data.lead,apiKeyFlagAccess(apiKey.permissions),{source:"USER",actor:{kind:"USER",userId:actor.id},sourceRef:`api-key:${apiKey.id}`});
    if(!flags.ok)return badRequest(flags.message);
    const mayRead={leads:hasApiKeyPermission(apiKey.permissions,"leads","read"),opportunities:hasApiKeyPermission(apiKey.permissions,"opportunities","read")};
    const made=await createApiRecords(actor,"combined",input.data,key,{leadContactFlags:flags,mayRead});
    const status=captureStatus(made.lead,made.opportunity), lead=captureAnswer(made.lead), opportunity=captureAnswer(made.opportunity);
    return NextResponse.json({...(status===409?{message:"Lead and opportunity already exist"}:{}),...made,lead,opportunity},{status});
  });
 }catch(error){
  if(error instanceof ApiKeyAuthenticationError)return apiKeyAuthErrorResponse(error.reason);
  if(error instanceof SyntaxError)return badRequest("Request body must be valid JSON");
  if(error instanceof Error && error.message==="LEAD_STATUS_UNKNOWN")return badRequest("Unknown lead status. Use one of the workspace's lead statuses (key or label).");
  if(error instanceof Error && error.message.startsWith("FEATURE_DISABLED"))return badRequest("Opportunities are not enabled for this workspace");
  return serverError("Unable to create Lead and Opportunity",error);
 }
}
