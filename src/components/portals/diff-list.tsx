"use client";

import type { PortalDocument } from "@/lib/portals/document";
import { blockWords, portalDiff, questionWords, type ChangeState } from "@/lib/portals/diff";

const STATE: Record<ChangeState, string> = { added: "New", removed: "Goes away", changed: "Changed" };
/** What visitors will notice when `after` takes the place of `before`, in a few lines. */
export function DiffList({ before, after }: { before: PortalDocument | null; after: PortalDocument }) {
    const diff = portalDiff(before, after);
    if (!before) return <p className="text-sm text-muted-foreground">This is the first version here: {after.pages.length} {after.pages.length === 1 ? "page" : "pages"} and {after.forms.length} {after.forms.length === 1 ? "form" : "forms"}.</p>;
    if (diff.same) return <p className="text-sm text-muted-foreground">Nothing changes: this is what is there now.</p>;
    const lines = [
        ...diff.pages.map((page) => ({ key: `page.${page.id}`, name: page.title, state: STATE[page.state], words: page.state === "changed" ? blockWords(page.blocks, page.settings) : "" })),
        ...diff.parts.map((part) => ({ key: `part.${part.id}`, name: `Shared part: ${part.title}`, state: STATE[part.state], words: part.state === "changed" ? blockWords(part.blocks, part.settings, "its name") : "" })),
        ...diff.forms.map((form) => ({ key: `form.${form.id}`, name: `Form: ${form.name}`, state: STATE[form.state], words: form.state === "changed" ? questionWords(form) : "" })),
        ...([[diff.order, "Order of the pages"], [diff.theme, "Theme"], [diff.menus, "Menus, top and bottom"], [diff.site, "Portal name, logo and search texts"], [diff.css, "Custom CSS"], [diff.languages, "Languages"], [diff.translations, "Translations"]] as const).filter(([on]) => on).map(([on, name]) => ({ key: name, name, state: STATE.changed, words: typeof on === "number" ? `${on} ${on === 1 ? "text" : "texts"}` : "" })),
    ];
    return <ul className="max-h-60 divide-y overflow-y-auto rounded-lg border">{lines.map((line) => <li key={line.key} className="flex items-baseline justify-between gap-3 px-3 py-1.5 text-sm"><span className="min-w-0 truncate">{line.name}</span><span className="shrink-0 text-xs text-muted-foreground">{line.words || line.state}</span></li>)}</ul>;
}
