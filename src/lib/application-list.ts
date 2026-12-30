/** The filters of the applications list, the same in the address bar, GET /api/applications and the export. */
export const APPLICATION_SHOW = [
    { value: 'all', label: 'All' },
    { value: 'open', label: 'Open' },
    { value: 'needed', label: 'Documents needed' },
    { value: 'review', label: 'Documents to review' },
    { value: 'ready', label: 'Documents complete' },
    { value: 'closed', label: 'Closed' },
] as const;
export type ApplicationShow = (typeof APPLICATION_SHOW)[number]['value'];
export const NO_OWNER = 'none';
export const MINE = 'me';

// Documents are only chased for applications that are still open.
const SHOW: Record<ApplicationShow, { state?: 'OPEN' | 'CLOSED'; documents?: 'NEEDED' | 'TO_REVIEW' | 'COMPLETE' }> = {
    all: {}, open: { state: 'OPEN' }, closed: { state: 'CLOSED' },
    needed: { state: 'OPEN', documents: 'NEEDED' }, review: { state: 'OPEN', documents: 'TO_REVIEW' }, ready: { state: 'OPEN', documents: 'COMPLETE' },
};

/** The conditions on application fields (`fields=[...]`, the same shape as on leads). Something unreadable filters by nothing. */
function fieldConditions(params: URLSearchParams) {
    const raw = params.get('fields');
    if (!raw || raw.length > 20_000) return null;
    try { const read = JSON.parse(raw); return read && typeof read === 'object' ? read : null; } catch { return null; }
}

/** Address parameters as the options of listApplications. Anything unknown is left out. */
export function applicationListFilters(params: URLSearchParams, userId: string) {
    const text = (key: string) => params.get(key)?.trim().slice(0, 200) || null;
    const show = text('show') ?? 'all';
    const owner = text('owner');
    return {
        leadId: text('leadId'), opportunityId: text('opportunityId'),
        stageName: text('stage'), programId: text('program'),
        ownerId: owner === MINE ? userId : owner,
        fields: fieldConditions(params),
        ...(Object.hasOwn(SHOW, show) ? SHOW[show as ApplicationShow] : {}),
    };
}
