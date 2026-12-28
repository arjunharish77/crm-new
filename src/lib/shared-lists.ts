import { apiFetch } from "@/lib/api";
import { keepSharedList, readSharedList, sharedListKey } from "@/lib/shared-list-store";

/**
 * A GET whose answer all this person's tabs share for one minute. Only for the workspace's setup (see the
 * rules in shared-list-store.ts), never for records or for what someone may do. `fresh` asks the server
 * whatever is kept, for the screen that has just changed the list.
 */
export async function sharedGet<T>(path: string, { fresh = false }: { fresh?: boolean } = {}): Promise<T> {
    const key = sharedListKey(path);
    const kept = key && !fresh ? readSharedList(key) : null;
    if (kept) return kept.data as T;
    const askedAt = Date.now();
    const data = await apiFetch<T>(path);
    // Someone else may have signed in, or the permissions changed, while it was on its way.
    if (key && sharedListKey(path) === key) keepSharedList(key, data, askedAt);
    return data;
}
