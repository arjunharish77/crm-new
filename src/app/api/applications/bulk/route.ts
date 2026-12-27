import { NextResponse } from "next/server";
import { changeApplications } from "@/lib/repositories/applications-postgres";
import { applicationHttpError } from "@/lib/server/application-http";
import { requireInternalUser } from "@/lib/server/auth";

/** A new owner, or another stage, for up to 100 applications. */
export async function POST(request: Request) {
    try {
        return NextResponse.json(await changeApplications(await requireInternalUser(request), await request.json().catch(() => null)));
    } catch (error) { return applicationHttpError(error); }
}
