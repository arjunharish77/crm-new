import type { NumberCell, NumbersView } from "@/lib/server/targets/store";
import type { TargetPeriodType, TargetScope } from "@/lib/targets";

// What is typed on a target's numbers page before it is saved. A cell holds text; "" takes the team's or
// everyone's number, and null says this person or team has no number at all.

export type CellKey = `${TargetScope}:${string}`;
export type NumberDraft = Partial<Record<CellKey, string | null>>;
export type NumberSave = { periodType: TargetPeriodType; scope: TargetScope; subjectId: string; repeats: boolean; periodStart: string; amount?: number | null; clear?: boolean };

/** The cell as saved: its own number, "" when it takes another's, null when it was given none. */
export const savedCell = (cell: NumberCell, scope: TargetScope): string | null => (cell.from !== scope ? "" : cell.amount === null ? null : String(cell.amount));

/** "1,20,000" and " 40 " are numbers. Null: not one above 0. */
export function typedNumber(text: string): number | null {
    const value = text.replace(/[,\s₹]/g, "");
    if (!/^\d+(?:\.\d{1,2})?$/.test(value)) return null;
    const number = Number(value);
    return number > 0 && number <= 9_999_999_999 ? number : null;
}

export function cellsOf(view: NumbersView): Array<{ key: CellKey; scope: TargetScope; subjectId: string; cell: NumberCell; name: string }> {
    return [
        { key: "EVERYONE:", scope: "EVERYONE", subjectId: "", cell: view.everyone, name: "Everyone" },
        ...view.teams.flatMap((team) => [
            { key: `TEAM_EACH:${team.id}` as const, scope: "TEAM_EACH" as const, subjectId: team.id, cell: team.each, name: `Each person of ${team.name}` },
            { key: `TEAM:${team.id}` as const, scope: "TEAM" as const, subjectId: team.id, cell: team.together, name: `${team.name} together` },
        ]),
        ...view.people.map((person) => ({ key: `PERSON:${person.id}` as const, scope: "PERSON" as const, subjectId: person.id, cell: person, name: person.name })),
    ];
}

/**
 * What to send, or why it can't be. `repeats`: from this week or month on; otherwise this one alone.
 * Saving a number again with the other choice counts as a change only for the cells that were touched.
 */
export function changesOf(view: NumbersView, draft: NumberDraft, repeats: boolean): { changes: NumberSave[]; problem: { key: CellKey; message: string } | null } {
    const changes: NumberSave[] = [];
    for (const { key, scope, subjectId, cell, name } of cellsOf(view)) {
        const typed = draft[key];
        if (typed === undefined) continue;
        const was = savedCell(cell, scope);
        const text = typed?.trim() ?? null;
        if (text === was || (text && was && typedNumber(text) === Number(was))) continue;
        const base = { periodType: view.periodType, scope, subjectId, repeats, periodStart: view.periodStart };
        if (text === null) { changes.push({ ...base, amount: null }); continue; }
        if (!text) {
            if (!repeats && !cell.onlyThis) return { changes, problem: { key, message: `${name}: this number repeats. To take it away, choose “From this one on”, or type a number for this one alone.` } };
            changes.push({ ...base, clear: true });
            continue;
        }
        const amount = typedNumber(text);
        if (amount === null) return { changes, problem: { key, message: `${name}: type a number above 0, with up to two decimals.` } };
        changes.push({ ...base, amount });
    }
    return { changes, problem: null };
}
