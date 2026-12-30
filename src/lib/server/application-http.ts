import { NextResponse } from 'next/server';
import { ZodError } from 'zod';
import { ApplicationError } from '@/lib/repositories/applications-postgres';
import { UnsupportedFilterError } from '@/lib/query-filters';
import { forbidden, unauthorized, serverError } from '@/lib/server/http';
export function applicationHttpError(error: unknown) {
    if (error instanceof ZodError) return NextResponse.json({ message: error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ') }, { status: 400 });
    if (error instanceof ApplicationError) return NextResponse.json({ message: error.message }, { status: error.status });
    if (error instanceof UnsupportedFilterError) return NextResponse.json({ message: "One of your filters uses a field that isn't there any more, or that you can't filter by. Take that filter out first." }, { status: 400 });
    if (error instanceof Error && error.message === 'UNAUTHORIZED') return unauthorized();
    if (error instanceof Error && error.message === 'FORBIDDEN') return forbidden();
    if (error instanceof Error && error.message.startsWith('MODULE_DISABLED')) return forbidden('Product Catalog and Applications is disabled for this workspace.');
    return serverError('Application request failed', error);
}
