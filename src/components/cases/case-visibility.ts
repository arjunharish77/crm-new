// Plain warnings before a change that would hide a case from the person making it. The rule itself
// is the server's (lib/server/case-access.ts): owner, queue members, people who can open the lead, admins.

export type CaseViewerAccess = { admin: boolean; owner: boolean; queue: boolean; lead: boolean };
export type CaseQueueOption = { id: string; name: string; isMember?: boolean };

/** Reassigning takes the case away from someone who can open it only as its owner. */
export function reassignWarning(access: CaseViewerAccess | null | undefined, newOwnerId: string, viewerId: string | null | undefined, newOwnerName?: string | null): string | null {
    if (!access || !newOwnerId || newOwnerId === viewerId) return null;
    if (access.admin || access.queue || access.lead) return null;
    return `You won't be able to open this case after this. You see it as its owner; from then on only ${newOwnerName || "the new owner"}, its queue and admins can.`;
}

/** A new case put in a queue the person isn't in goes to that queue's members. */
export function newCaseQueueWarning(queue: CaseQueueOption | null | undefined, isAdmin: boolean): string | null {
    if (!queue || isAdmin || queue.isMember !== false) return null;
    return `You're not in the ${queue.name} queue, so you won't be able to open this case after you create it. Leave the queue empty to keep it yourself.`;
}
