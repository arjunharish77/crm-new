import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks=vi.hoisted(()=>({actor:{id:"admin-a",tenantId:"tenant-a"},auth:vi.fn(),required:vi.fn(),request:vi.fn(),rotate:vi.fn()}));
vi.mock("@/lib/server/auth",()=>({requireTenantAdmin:mocks.auth}));
vi.mock("@/lib/server/api-keys",()=>({requestApiKeyRotationForTenant:mocks.request,rotateApiKeyForTenant:mocks.rotate}));
vi.mock("@/lib/server/privileged-actions",()=>({isPrivilegedActionApprovalRequired:mocks.required}));
import { POST } from "@/app/api/settings/api-keys/[id]/rotate/route";
const send=(body?:unknown)=>POST(new Request("http://localhost/api/settings/api-keys/key-a/rotate",{method:"POST",...(body===undefined?{}:{body:JSON.stringify(body)})}),{params:Promise.resolve({id:"key-a"})});
beforeEach(()=>{
  vi.clearAllMocks();mocks.auth.mockResolvedValue(mocks.actor);mocks.required.mockResolvedValue(true);
  mocks.request.mockResolvedValue({pendingApproval:true,requestId:"approval-a",approvalStatus:"PENDING"});
  mocks.rotate.mockResolvedValue({id:"key-a",secret:"generated-once"});
});
describe("API-key rotation route",()=>{
  it("requires current tenant admin before preparing any rotation",async()=>{
    mocks.auth.mockRejectedValueOnce(new Error("FORBIDDEN"));expect((await send()).status).toBe(403);expect(mocks.rotate).not.toHaveBeenCalled();expect(mocks.request).not.toHaveBeenCalled();
  });
  it("requests approval without generating a secret",async()=>{
    const response=await send();expect(await response.json()).toMatchObject({pendingApproval:true,requestId:"approval-a"});expect(mocks.rotate).not.toHaveBeenCalled();expect(mocks.request).toHaveBeenCalledWith(mocks.actor,"key-a");
  });
  it("forwards the claim ID with the authenticated actor, ignoring supplied identities",async()=>{
    const response=await send({approvalRequestId:"approval-a",tenantId:"foreign",requestedBy:"other",approvedBy:"other"});
    expect(mocks.rotate).toHaveBeenCalledWith(mocks.actor,"key-a","approval-a");expect(mocks.request).not.toHaveBeenCalled();expect(response.headers.get("cache-control")).toBe("no-store");expect(await response.json()).toMatchObject({secret:"generated-once"});
  });
  it("keeps immediate rotation when approval is disabled",async()=>{
    mocks.required.mockResolvedValueOnce(false);expect((await send()).status).toBe(200);expect(mocks.rotate).toHaveBeenCalledWith(mocks.actor,"key-a",undefined);
  });
  it.each(["REQUEST_NOT_APPROVED","ROTATION_APPROVAL_STALE","ROTATION_APPROVAL_REQUIRED"])("returns a safe retry explanation for %s",async(message)=>{
    mocks.rotate.mockRejectedValueOnce(new Error(message));const response=await send({approvalRequestId:"approval-a"});expect(response.status).toBe(400);expect(JSON.stringify(await response.json())).not.toContain("generated-once");
  });
  it.each([true,{},"",null])("rejects an invalid approval claim %j",async(approvalRequestId)=>{
    expect((await send({approvalRequestId})).status).toBe(400);expect(mocks.rotate).not.toHaveBeenCalled();expect(mocks.request).not.toHaveBeenCalled();
  });
});
