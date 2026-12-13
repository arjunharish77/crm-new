// Case create defaults (C10). Client-safe: the dialog and the server share them.
export type CaseRequester = { requesterName?: string | null; requesterEmail?: string | null; requesterPhone?: string | null };

// The requester is one person: with no requester name given, the linked lead is the requester
// (name, email and phone together); with a name given, nothing is copied.
export function requesterFromLead<T extends CaseRequester & Record<string, unknown>>(input: T, lead: { name?: string | null; email?: string | null; phone?: string | null } | null): T & CaseRequester {
    if (!lead || (typeof input.requesterName === "string" && input.requesterName.trim())) return input;
    return { ...input, requesterName: lead.name ?? null, requesterEmail: lead.email ?? null, requesterPhone: lead.phone ?? null };
}

export type CaseCreateOptions = {
    types: Array<{ id: string; name: string }>;
    priorities: Array<{ id: string; name: string; level: number }>;
    statuses: Array<{ id: string; name: string; category: string; isClosedStatus: boolean }>;
    queues: Array<{ id: string; name: string }>;
    defaultTypeId: string | null;
    defaultPriorityId: string | null;
};

export function initialCaseChoice(options: CaseCreateOptions | null): { typeId: string; priorityId: string } {
    return { typeId: options?.defaultTypeId ?? "", priorityId: options?.defaultPriorityId ?? "" };
}
