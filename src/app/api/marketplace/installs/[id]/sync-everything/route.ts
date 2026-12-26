import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { countEverythingForApp, sendEverythingToApp } from "@/lib/server/marketplace-sync";
import { marketplaceErrorResponse } from "@/lib/server/http";

// "Send everything" (BE-15; owner, 25 Dec 2026): a connected app normally gets only what changes. GET
// says how many records sending everything would be; POST starts it, after the admin confirmed that count.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    return NextResponse.json({ counts: await countEverythingForApp(user, (await params).id) });
  } catch (error) {
    return marketplaceErrorResponse(error, "Failed to count the records");
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    return NextResponse.json(await sendEverythingToApp(user, (await params).id));
  } catch (error) {
    return marketplaceErrorResponse(error, "Failed to start sending everything");
  }
}
