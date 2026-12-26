import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { forbidden } from "@/lib/server/http";
import { emptyFromRecycleBin, listRecycleBinForTenant } from "@/lib/server/recycle-bin";
import { recycleBinError } from "./errors";

// Settings › Data model › Recycle bin: deleted leads and opportunities, for admins only (they see the
// whole workspace, so there is no record access to apply).
export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const params = new URL(request.url).searchParams;
    return NextResponse.json(await listRecycleBinForTenant(user, { type: params.get("type"), search: params.get("search"), page: Number(params.get("page")), limit: Number(params.get("limit")) }));
  } catch (error) {
    return recycleBinError(error, "Failed to load the recycle bin");
  }
}

// { ids }: gone for good.
export async function DELETE(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const body = await request.json().catch(() => null);
    return NextResponse.json({ deleted: await emptyFromRecycleBin(user, body?.ids) });
  } catch (error) {
    return recycleBinError(error, "Failed to delete for good");
  }
}
