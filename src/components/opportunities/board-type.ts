import type { OpportunityType } from "@/types/opportunities";

/**
 * The type the board opens on (it shows one type's stages at a time): the last one used, else the type
 * with the most open deals, else the first in the list.
 */
export function boardTypeToOpen(types: ReadonlyArray<Pick<OpportunityType, "id">>, lastUsed: string | null, openDeals: Record<string, number> = {}): string | null {
    if (lastUsed && types.some((type) => type.id === lastUsed)) return lastUsed;
    let best: string | null = null;
    for (const type of types) if (best === null || (openDeals[type.id] ?? 0) > (openDeals[best] ?? 0)) best = type.id;
    return best;
}
