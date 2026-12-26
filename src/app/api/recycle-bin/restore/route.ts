import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { forbidden } from "@/lib/server/http";
import { restoreFromRecycleBin } from "@/lib/server/recycle-bin";
import { recycleBinError } from "../errors";

// { ids }: back where they were. Returns how many, and why any couldn't come back.
export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const body = await request.json().catch(() => null);
    return NextResponse.json(await restoreFromRecycleBin(user, body?.ids));
  } catch (error) {
    return recycleBinError(error, "Failed to restore");
  }
}
