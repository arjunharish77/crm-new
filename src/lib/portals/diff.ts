import type { PortalNode } from "@/lib/portals/blocks";
import type { PortalDocument, PortalPage } from "@/lib/portals/document";
import type { PortalForm } from "@/lib/portals/forms";

// What changes for visitors when one version takes the place of another. Pure; the publish window puts it in words.

export type ChangeState = "added" | "removed" | "changed";
export type BlockCounts = { added: number; changed: number; removed: number; moved: number };
export type PageChange = { id: string; title: string; state: ChangeState; blocks: BlockCounts; /** Its name, address, kind or search text. */ settings: boolean };
export type FormChange = { id: string; name: string; state: ChangeState; questions: { added: number; changed: number; removed: number }; settings: boolean };
export type PortalDiff = {
    pages: PageChange[]; parts: PageChange[]; forms: FormChange[];
    /** Pages in another order. */
    order: boolean; theme: boolean; menus: boolean; site: boolean; css: boolean; languages: boolean; translations: number;
    same: boolean;
};

const equal = (first: unknown, second: unknown): boolean => {
    if (first === second) return true;
    if (!first || !second || typeof first !== "object" || typeof second !== "object" || Array.isArray(first) !== Array.isArray(second)) return false;
    const names = new Set([...Object.keys(first), ...Object.keys(second)]);
    return [...names].every((name) => equal((first as Record<string, unknown>)[name], (second as Record<string, unknown>)[name]));
};

type Flat = Map<string, { node: PortalNode; parent: string | null }>;
function flatten(nodes: readonly PortalNode[], out: Flat = new Map(), parent: string | null = null): Flat {
    for (const node of nodes) { out.set(node.id, { node, parent }); if (node.children) flatten(node.children, out, node.id); }
    return out;
}
const childIds = (flat: Flat, parent: string | null) => [...flat].filter(([, entry]) => entry.parent === parent).map(([id]) => id);

export function blockChanges(before: readonly PortalNode[], after: readonly PortalNode[]): BlockCounts {
    const counts: BlockCounts = { added: 0, changed: 0, removed: 0, moved: 0 };
    if (before === after) return counts;
    const old = flatten(before), now = flatten(after);
    for (const id of old.keys()) if (!now.has(id)) counts.removed += 1;
    const stayed = new Set<string | null>();
    for (const [id, { node, parent }] of now) {
        const was = old.get(id);
        if (!was) { counts.added += 1; continue; }
        if (was.node !== node && (was.node.type !== node.type || was.node.name !== node.name || !equal(was.node.props, node.props) || !equal(was.node.style, node.style))) counts.changed += 1;
        if (was.parent !== parent) counts.moved += 1; else stayed.add(parent);
    }
    // Blocks that stayed in their box but changed places there: one move per box is enough to know.
    for (const parent of stayed) {
        const inBoth = (id: string) => old.get(id)?.parent === parent && now.get(id)?.parent === parent;
        const first = childIds(old, parent).filter(inBoth), second = childIds(now, parent).filter(inBoth);
        if (first.some((id, at) => id !== second[at])) counts.moved += 1;
    }
    return counts;
}
const anyBlock = (counts: BlockCounts) => counts.added + counts.changed + counts.removed + counts.moved > 0;
const allOf = (nodes: readonly PortalNode[]) => flatten(nodes).size;

/** Every entry of two lists by its id: new ones, changed ones (as `compare` says) and the ones that are gone. */
function eachChange<T extends { id: string }, C>(before: readonly T[], after: readonly T[], make: { added: (entry: T) => C; removed: (entry: T) => C; compare: (was: T, is: T) => C | null }): C[] {
    const old = new Map(before.map((entry) => [entry.id, entry])), out: C[] = [];
    for (const entry of after) { const was = old.get(entry.id); const change = !was ? make.added(entry) : was === entry ? null : make.compare(was, entry); if (change) out.push(change); }
    const now = new Set(after.map((entry) => entry.id));
    for (const entry of before) if (!now.has(entry.id)) out.push(make.removed(entry));
    return out;
}
const none: BlockCounts = { added: 0, changed: 0, removed: 0, moved: 0 };

export function portalDiff(before: PortalDocument | null, after: PortalDocument): PortalDiff {
    const old = before ?? { ...after, pages: [], parts: [], forms: [], translations: {} };
    const pageRest = ({ sections: _, ...rest }: PortalPage) => rest;
    const pages = eachChange<PortalPage, PageChange>(old.pages, after.pages, {
        added: (page) => ({ id: page.id, title: page.title, state: "added", settings: false, blocks: { ...none, added: allOf(page.sections) } }),
        removed: (page) => ({ id: page.id, title: page.title, state: "removed", settings: false, blocks: { ...none, removed: allOf(page.sections) } }),
        compare: (was, is) => { const blocks = blockChanges(was.sections, is.sections), settings = !equal(pageRest(was), pageRest(is)); return anyBlock(blocks) || settings ? { id: is.id, title: is.title, state: "changed", settings, blocks } : null; },
    });
    const parts = eachChange<PortalDocument["parts"][number], PageChange>(old.parts, after.parts, {
        added: (part) => ({ id: part.id, title: part.name, state: "added", settings: false, blocks: { ...none, added: allOf([part.node]) } }),
        removed: (part) => ({ id: part.id, title: part.name, state: "removed", settings: false, blocks: { ...none, removed: allOf([part.node]) } }),
        compare: (was, is) => { const blocks = blockChanges([was.node], [is.node]), settings = was.name !== is.name; return anyBlock(blocks) || settings ? { id: is.id, title: is.name, state: "changed", settings, blocks } : null; },
    });
    const questionsOf = (form: PortalForm) => form.steps.flatMap((step) => step.fields.map((field) => ({ ...field, step: step.id })));
    const forms = eachChange<PortalForm, FormChange>(old.forms, after.forms, {
        added: (form) => ({ id: form.id, name: form.name, state: "added", settings: false, questions: { added: questionsOf(form).length, changed: 0, removed: 0 } }),
        removed: (form) => ({ id: form.id, name: form.name, state: "removed", settings: false, questions: { added: 0, changed: 0, removed: questionsOf(form).length } }),
        compare: (was, is) => {
            const states = eachChange(questionsOf(was), questionsOf(is), { added: () => "added" as const, removed: () => "removed" as const, compare: (first, second) => equal(first, second) ? null : "changed" as const });
            const questions = { added: 0, changed: 0, removed: 0 };
            for (const state of states) questions[state] += 1;
            const bare = (form: PortalForm) => ({ ...form, steps: form.steps.map((step) => ({ ...step, fields: step.fields.map((field) => field.id) })) });
            const settings = !states.length ? !equal(bare(was), bare(is)) : !equal({ ...bare(was), steps: was.steps.map(({ fields: _, ...step }) => step) }, { ...bare(is), steps: is.steps.map(({ fields: _, ...step }) => step) });
            return states.length || settings ? { id: is.id, name: is.name, state: "changed", settings, questions } : null;
        },
    });
    const stayed = (list: PortalPage[], other: PortalPage[]) => list.filter((page) => other.some((entry) => entry.id === page.id)).map((page) => page.id);
    const { css: cssBefore, ...siteBefore } = old.site, { css: cssAfter, ...siteAfter } = after.site;
    let translations = 0;
    for (const language of new Set([...Object.keys(old.translations), ...Object.keys(after.translations)])) {
        const was = old.translations[language] ?? {}, is = after.translations[language] ?? {};
        for (const key of new Set([...Object.keys(was), ...Object.keys(is)])) if ((was[key] ?? "") !== (is[key] ?? "")) translations += 1;
    }
    const diff = {
        pages, parts, forms, order: !!before && !equal(stayed(old.pages, after.pages), stayed(after.pages, old.pages)),
        theme: !!before && !equal(old.theme, after.theme), menus: !!before && (!equal(old.menus, after.menus) || old.headerPartId !== after.headerPartId || old.footerPartId !== after.footerPartId),
        site: !!before && !equal(siteBefore, siteAfter), css: !!before && cssBefore !== cssAfter, languages: !!before && !equal(old.languages, after.languages), translations,
    };
    return { ...diff, same: !!before && !pages.length && !parts.length && !forms.length && !diff.order && !diff.theme && !diff.menus && !diff.site && !diff.css && !diff.languages && !translations };
}

const count = (number: number, one: string, many = `${one}s`) => `${number} ${number === 1 ? one : many}`;
/** "3 blocks added, 1 changed" */
export function blockWords(blocks: BlockCounts, settings: boolean, settingsWords = "page settings"): string {
    const out: string[] = [];
    for (const [number, word] of [[blocks.added, "added"], [blocks.changed, "changed"], [blocks.moved, "moved"], [blocks.removed, "removed"]] as const) if (number) out.push(out.length ? `${number} ${word}` : `${count(number, "block")} ${word}`);
    if (settings) out.push(settingsWords);
    return out.join(", ");
}
export function questionWords(change: FormChange): string {
    const out: string[] = [];
    for (const [number, word] of [[change.questions.added, "added"], [change.questions.changed, "changed"], [change.questions.removed, "removed"]] as const) if (number) out.push(out.length ? `${number} ${word}` : `${count(number, "question")} ${word}`);
    if (change.settings) out.push("form settings");
    return out.join(", ");
}
