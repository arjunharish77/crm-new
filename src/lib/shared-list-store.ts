import { storageGet, storageSet } from "@/lib/storage";
import { registerSessionCache, sessionCacheScope } from "@/lib/session-cache-registry";

// Lists that rarely change (statuses, fields, types, branding, display settings), kept for one minute in
// the browser so that opening many records in new tabs doesn't ask for them again in each tab (owner,
// 28 Dec 2026). Read them through sharedGet (shared-lists.ts). Three rules:
//   1. the setup of the workspace only: never a record, and never what a person may do. Access is asked
//      for by every tab, and a change to it starts a new set here (`access` below);
//   2. an answer belongs to one person in one workspace, and all are dropped on sign-in, sign-out and
//      impersonation;
//   3. a change to the setup sent from this browser drops them all, also an answer still on its way. A change to a
//      record (a saved lead, a note, a ticked task) leaves them (own-changes.ts; FE-06, audit of January 2027).
const KEPT_MS = 60_000;
const PREFIX = "crm.list|";
const DROPPED = "crm.lists-dropped";
const MAX_LENGTH = 400_000;

let access = "";

/** The signed-in person as the server just described them: other permissions, other set of lists. */
export function setSharedListAccess(person: unknown) {
    let hash = 5381;
    const text = JSON.stringify(person ?? null);
    for (let index = 0; index < text.length; index += 1) hash = ((hash * 33) ^ text.charCodeAt(index)) >>> 0;
    access = `${hash.toString(36)}.${text.length.toString(36)}`;
}

/** Stands for what this person may do: part of the name of everything that is kept for them. */
export const sharedListAccess = () => access;

const droppedAt = () => Number(storageGet(DROPPED)) || 0;

/** Where an answer to `path` is kept for this person; null when nobody is signed in. */
export function sharedListKey(path: string): string | null {
    const scope = sessionCacheScope();
    return scope === "signed-out" ? null : `${PREFIX}${scope}|${access}|${path}`;
}

function fresh(raw: string | null, now: number): { at: number; data: unknown } | null {
    try {
        const entry = raw ? JSON.parse(raw) : null;
        // An answer dated ahead means the computer's clock was changed.
        return entry && typeof entry.at === "number" && entry.at <= now && now - entry.at < KEPT_MS && entry.at > droppedAt() ? entry : null;
    } catch {
        return null;
    }
}

export function readSharedList(key: string): { data: unknown } | null {
    return fresh(storageGet(key), Date.now());
}

/** `askedAt`: when the request started. An answer from before the last change is not kept. */
export function keepSharedList(key: string, data: unknown, askedAt: number) {
    if (askedAt <= droppedAt()) return;
    const text = JSON.stringify({ at: askedAt, data: data ?? null });
    if (text.length > MAX_LENGTH) return;
    removeLists((raw) => !fresh(raw, Date.now()));
    storageSet(key, text);
}

export function dropSharedLists() {
    storageSet(DROPPED, String(Date.now()));
    removeLists(() => true);
}

function removeLists(which: (raw: string | null) => boolean) {
    try {
        const target = window.localStorage;
        const doomed: string[] = [];
        for (let index = 0; index < target.length; index += 1) {
            const key = target.key(index);
            if (key?.startsWith(PREFIX) && which(target.getItem(key))) doomed.push(key);
        }
        doomed.forEach((key) => target.removeItem(key));
    } catch {
        // No storage here: there is nothing kept.
    }
}

registerSessionCache(dropSharedLists);
