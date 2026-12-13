import { NextResponse } from "next/server";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { ApiKeyAuthenticationError, runApiKeyRequest, hasApiKeyPermission } from "@/lib/server/api-keys";
import { listOpportunityTypesForTenant } from "@/lib/server/crm";
import { apiKeyAuthErrorResponse, forbidden, serverError } from "@/lib/server/http";
export async function GET(request:Request){
 try{
  return await runApiKeyRequest(request,{method:"GET",path:new URL(request.url).pathname,rawBody:""}, async ({ apiKey, tenantId }) => {
    await assertFeatureEnabled(tenantId, "opportunityEnabled");
    if(!hasApiKeyPermission(apiKey.permissions,"opportunities","read")&&!hasApiKeyPermission(apiKey.permissions,"opportunities","create"))return forbidden("Opportunity read or create permission is required");
    return NextResponse.json(await listOpportunityTypesForTenant({id:apiKey.id,tenantId}));
  });
 }catch(error){if(error instanceof ApiKeyAuthenticationError)return apiKeyAuthErrorResponse(error.reason);return serverError("Unable to list Opportunity types",error);}
}
