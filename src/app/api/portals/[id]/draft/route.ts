import { NextResponse } from "next/server";
import { MAX_DOCUMENT_BYTES } from "@/lib/portals/document";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { saveDraft } from "@/lib/server/portals/store";

type Params = { params: Promise<{ id: string }> };

export async function PUT(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await saveDraft(user, (await params).id, await jsonBody(request, MAX_DOCUMENT_BYTES + 64 * 1024)));
  } catch (error) {
    return portalErrorResponse(error, "The draft couldn't be saved. Try again.");
  }
}
