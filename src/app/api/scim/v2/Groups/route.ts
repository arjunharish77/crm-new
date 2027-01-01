import { SCIM_BODY_BYTES, runScimRequest, parseListParams, scimErrorResponse, scimJson } from "@/lib/server/scim-http";
import { readJsonAtMost } from "@/lib/server/read-at-most";
import { listScimGroups, createScimGroup } from "@/lib/server/scim";

export async function GET(request: Request) {
  try {
    return await runScimRequest(request, "read", async ctx => {
      const url = new URL(request.url);
      const result = await listScimGroups(ctx, parseListParams(url));
      return scimJson(result);
    });
  } catch (error) {
    return scimErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    return await runScimRequest(request, "write", async ctx => {
      const body = (await readJsonAtMost(request, SCIM_BODY_BYTES)).body ?? {};
      const result = await createScimGroup(ctx, body);
      return scimJson(result, 201);
    });
  } catch (error) {
    return scimErrorResponse(error);
  }
}
