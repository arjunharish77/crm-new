import { NextResponse } from "next/server";
import { applyApplicationImport, checkApplicationImport, recentApplicationImports } from "@/lib/server/application-import";
import { applicationHttpError } from "@/lib/server/application-http";
import { requireTenantAdmin } from "@/lib/server/auth";

/** The imports of the last weeks, which can still be undone. */
export async function GET(request: Request) {
    try {
        return NextResponse.json({ imports: await recentApplicationImports(await requireTenantAdmin(request)) });
    } catch (error) { return applicationHttpError(error); }
}

/** Applications from a file: checked first, and saved only with `save`. */
export async function POST(request: Request) {
    try {
        const user = await requireTenantAdmin(request);
        const body: any = await request.json().catch(() => null);
        return NextResponse.json(body?.save === true ? await applyApplicationImport(user, body.rows, body.fileName, body.lines) : await checkApplicationImport(user, body?.rows, body?.lines));
    } catch (error) { return applicationHttpError(error); }
}
