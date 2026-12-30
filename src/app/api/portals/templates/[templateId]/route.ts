import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { deleteTemplate } from "@/lib/server/portals/team";

type Params = { params: Promise<{ templateId: string }> };

export async function DELETE(request: Request, { params }: Params) {
  try {
    const user = await requireInternalUser(request);
    await deleteTemplate(user, (await params).templateId);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return portalErrorResponse(error, "The template couldn't be deleted. Try again.");
  }
}
