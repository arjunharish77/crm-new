import { NextResponse } from "next/server";
import { undoApplicationImport } from "@/lib/server/application-import";
import { applicationHttpError } from "@/lib/server/application-http";
import { requireTenantAdmin } from "@/lib/server/auth";

/** Deletes what an import created, except what somebody worked on since. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
    try {
        return NextResponse.json(await undoApplicationImport(await requireTenantAdmin(request), (await params).id));
    } catch (error) { return applicationHttpError(error); }
}
