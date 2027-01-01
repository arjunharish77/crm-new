import { SCIM_BODY_BYTES, runScimRequest, scimErrorResponse, scimJson } from "@/lib/server/scim-http";
import { readJsonAtMost } from "@/lib/server/read-at-most";
import { getScimGroupById, replaceScimGroup, patchScimGroup, deleteScimGroup } from "@/lib/server/scim";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    return await runScimRequest(request, "read", async ctx => {
      const { id } = await params;
      const result = await getScimGroupById(ctx, id);
      return scimJson(result);
    });
  } catch (error) {
    return scimErrorResponse(error);
  }
}

export async function PUT(request: Request, { params }: Params) {
  try {
    return await runScimRequest(request, "write", async ctx => {
      const { id } = await params;
      const body = (await readJsonAtMost(request, SCIM_BODY_BYTES)).body ?? {};
      const result = await replaceScimGroup(ctx, id, body);
      return scimJson(result);
    });
  } catch (error) {
    return scimErrorResponse(error);
  }
}

export async function PATCH(request: Request, { params }: Params) {
  try {
    return await runScimRequest(request, "write", async ctx => {
      const { id } = await params;
      const body = (await readJsonAtMost(request, SCIM_BODY_BYTES)).body ?? {};
      const operations = Array.isArray(body?.Operations) ? body.Operations : [];
      const result = await patchScimGroup(ctx, id, operations);
      return scimJson(result);
    });
  } catch (error) {
    return scimErrorResponse(error);
  }
}

export async function DELETE(request: Request, { params }: Params) {
  try {
    return await runScimRequest(request, "write", async ctx => {
      const { id } = await params;
      await deleteScimGroup(ctx, id);
      return new Response(null, { status: 204 });
    });
  } catch (error) {
    return scimErrorResponse(error);
  }
}
