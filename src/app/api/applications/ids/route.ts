import { NextResponse } from "next/server";
import { applicationListFilters } from "@/lib/application-list";
import { applicationIds } from "@/lib/repositories/applications-postgres";
import { applicationHttpError } from "@/lib/server/application-http";
import { requireInternalUser } from "@/lib/server/auth";

/** What "Select all matching" selects: the ids for the list's own filters. A filter that can't be applied, on a field that was deleted for example, is refused: leaving it out would select everything. */
export async function GET(request: Request) {
    try {
        const user = await requireInternalUser(request);
        const params = new URL(request.url).searchParams;
        return NextResponse.json(await applicationIds(user, params.get("search") || "", { ...applicationListFilters(params, user.id), strictFields: true }));
    } catch (error) { return applicationHttpError(error); }
}
