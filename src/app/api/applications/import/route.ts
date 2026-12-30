import { NextResponse } from "next/server";
import { applicationImportFields, applyApplicationImport, checkApplicationImport, recentApplicationImports } from "@/lib/server/application-import";
import { applicationHttpError } from "@/lib/server/application-http";
import { requireTenantAdmin } from "@/lib/server/auth";

/** The imports of the last weeks, which can still be undone, and the workspace's own fields a column can fill. */
export async function GET(request: Request) {
    try {
        const user = await requireTenantAdmin(request);
        return NextResponse.json({ imports: await recentApplicationImports(user), fields: await applicationImportFields(user) });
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
