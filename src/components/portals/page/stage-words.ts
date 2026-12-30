import { stageNameKey, type PortalSettings } from "@/lib/portals/settings";
import type { PortalOptions } from "../portal-api";

// Every programme has its own stages, mostly with the same names. People set the words once for each name.

export type StageName = { name: string; ids: string[] };
export function stageNames(packKey: string, options: Pick<PortalOptions, "programmes" | "opportunityTypes">, settings: PortalSettings): StageName[] {
    const { programIds, opportunityTypeId } = settings.pack, byName = new Map<string, StageName>();
    const lists = packKey === "education"
        ? options.programmes.filter((programme) => !programIds.length || programIds.includes(programme.id)).map((programme) => programme.stages ?? [])
        : options.opportunityTypes.filter((type, at) => opportunityTypeId ? type.id === opportunityTypeId : at === 0).map((type) => type.allStages ?? type.stages);
    for (const stage of lists.flat()) {
        const key = stage.name.trim().toLowerCase(), known = byName.get(key);
        if (known) known.ids.push(stage.id); else byName.set(key, { name: stage.name, ids: [stage.id] });
    }
    return [...byName.values()];
}
type Words = PortalSettings["stageWords"][string];
export const wordsOfStage = (settings: PortalSettings, stage: StageName): Words | undefined => { const id = stage.ids.find((one) => settings.stageWords[one]); return id ? settings.stageWords[id] : undefined; };
/** The same words for every stage of this name; nothing said: the entry goes. */
export function writeStage(settings: PortalSettings, stage: StageName, change: { label?: string; text?: string; hidden?: boolean }): PortalSettings {
    const now = { label: "", ...wordsOfStage(settings, stage), ...change }, stageWords = { ...settings.stageWords };
    const next: Words = { label: now.label, ...(now.text ? { text: now.text } : {}), ...(now.hidden ? { hidden: true } : {}) };
    // Kept under the name as well: a programme that is added later has the same words from its first day.
    for (const id of [...stage.ids, stageNameKey(stage.name)]) if (next.label || next.text || next.hidden) stageWords[id] = next; else delete stageWords[id];
    return { ...settings, stageWords };
}

/** "2, 7" as days for reminders; null when it isn't up to five numbers from 1 to 60. */
export function readDays(typed: string): number[] | null {
    const parts = typed.split(/[\s,;]+/).filter(Boolean), days = parts.map(Number);
    return days.length <= 5 && days.every((day) => Number.isInteger(day) && day >= 1 && day <= 60) ? [...new Set(days)].sort((one, two) => one - two) : null;
}
/** "24, 1" as hours for reminders; null when it isn't up to three numbers from 1 to 168. */
export function readHours(typed: string): number[] | null {
    const parts = typed.split(/[\s,;]+/).filter(Boolean), hours = parts.map(Number);
    return hours.length <= 3 && hours.every((hour) => Number.isInteger(hour) && hour >= 1 && hour <= 168) ? [...new Set(hours)].sort((one, two) => two - one) : null;
}
