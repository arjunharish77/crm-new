"use client";

import { useDeferredValue, useMemo, useState } from "react";
import { ListPager, usePagedList } from "@/components/common/list-pager";
import { EmptyState } from "@/components/common/empty-state";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { translatableTexts } from "@/lib/portals/problems";
import { isRightToLeft, languageLabel } from "@/lib/portals/text";
import { useBuilder, useBuilderBase } from "./builder-context";
import { ChoiceControl, SwitchControl } from "./controls";
import { RichText } from "./rich-text-lazy";

// Every wording a visitor reads, beside its translation. What has none shows in the main language.

export function TranslationsMiddle() {
    const { setUi, settings } = useBuilderBase(), document = useDeferredValue(useBuilder((state) => state.document)), { main, others } = document.languages;
    const [chosen, setChosen] = useState<string | null>(null), [find, setFind] = useState(""), [onlyMissing, setOnlyMissing] = useState(false), [where, setWhere] = useState<string | undefined>();
    const language = chosen && others.includes(chosen) ? chosen : others[0], all = useMemo(() => translatableTexts(document, settings.privacy, settings.stageWords, settings.interviews.text, settings.shownFields), [document, settings]), done = (language && document.translations[language]) || {};
    const missing = all.filter((entry) => !done[entry.key]?.trim()).length, words = find.trim().toLowerCase();
    // What was missing when the list was made stays in it while it is being translated.
    const [kept, setKept] = useState<ReadonlySet<string>>(new Set());
    const list = all.filter((entry) => (!where || entry.where === where) && (!onlyMissing || !done[entry.key]?.trim() || kept.has(entry.key)) && (!words || `${entry.text} ${done[entry.key] ?? ""}`.toLowerCase().includes(words)));
    const paged = usePagedList(list, 25, `${language}|${where}|${onlyMissing}|${words}`);
    if (!language) return <div className="flex-1 overflow-auto"><EmptyState title="The portal has one language" description="Add another one under Portal, Languages. Then everything on the pages can be translated here." action={<Button type="button" onClick={() => setUi({ middle: "canvas", panel: "site" })}>Add a language</Button>} /></div>;
    return (
        <div className="flex min-h-0 flex-1 flex-col bg-background">
            <div className="flex flex-wrap items-end gap-2 border-b bg-card px-3 py-2">
                <div className="w-40"><ChoiceControl label="Language" quiet value={language} choices={others.map((code) => ({ value: code, label: languageLabel(code) }))} onChange={(code) => setChosen(code ?? null)} /></div>
                <div className="w-52"><ChoiceControl label="Where" quiet value={where} none="Everywhere" choices={[...new Set(all.map((entry) => entry.where))].map((value) => ({ value, label: value }))} onChange={setWhere} /></div>
                <Input value={find} onChange={(event) => setFind(event.target.value)} placeholder="Find words" aria-label="Find words" className="w-44" />
                <div className="w-44"><SwitchControl label="Only what is missing" value={onlyMissing} onChange={(on) => { setOnlyMissing(on); setKept(new Set()); }} /></div>
                <p className="ml-auto pb-2 text-xs text-muted-foreground">{missing ? `${missing} of ${all.length} not translated` : "Everything is translated"}</p>
            </div>
            <div className="min-h-0 flex-1 overflow-auto p-4">
                {!list.length ? <EmptyState variant="inline" kind="no-match" title="Nothing found" /> : (
                    <ul className="mx-auto max-w-5xl divide-y rounded-lg border bg-card">
                        {paged.items.map((entry) => <Line key={`${language}.${entry.key}`} entry={entry} language={language} main={main} value={done[entry.key] ?? ""} onStart={() => setKept((now) => now.has(entry.key) ? now : new Set([...now, entry.key]))} />)}
                    </ul>
                )}
                <div className="mx-auto max-w-5xl"><ListPager paging={paged} label="Texts" className="pt-2" /></div>
            </div>
        </div>
    );
}
function Line({ entry, language, main, value, onStart }: { entry: ReturnType<typeof translatableTexts>[number]; language: string; main: string; value: string; onStart: () => void }) {
    const { edit, readOnly } = useBuilderBase(), [text, setText] = useState<string | null>(null), rich = entry.key.endsWith(".html"), long = rich || entry.text.length > 70;
    const set = (next: string) => { onStart(); edit((document) => { const words = { ...document.translations[language] }; if (next.trim()) words[entry.key] = next; else delete words[entry.key]; return { ...document, translations: { ...document.translations, [language]: words } }; }, { group: `words.${language}.${entry.key}` }); };
    const props = { value: text ?? value, disabled: readOnly, maxLength: 30000, dir: isRightToLeft(language) ? "rtl" : "ltr", lang: language, "aria-label": `${languageLabel(language)}: ${entry.text.replace(/<[^>]*>/g, " ").slice(0, 80)}`, placeholder: entry.text.replace(/<[^>]*>/g, " ").slice(0, 80), onFocus: () => setText(value), onBlur: () => setText(null), onChange: (event: { target: { value: string } }) => { setText(event.target.value); set(event.target.value); } };
    return (
        <li className="grid gap-2 px-3 py-2 md:grid-cols-2 md:gap-4">
            <div className="min-w-0"><p lang={main} dir={isRightToLeft(main) ? "rtl" : "ltr"} className="whitespace-pre-wrap break-words text-sm">{rich ? entry.text.replace(/<\/(?:p|h[1-6]|li)>/g, "\n").replace(/<[^>]*>/g, "").trim() : entry.text}</p><p className="text-xs text-muted-foreground">{entry.where}</p></div>
            {rich ? <RichText label={`${languageLabel(language)} text`} value={value} onChange={set} disabled={readOnly} /> : long ? <Textarea {...props} rows={2} className="min-h-0 text-sm" /> : <Input {...props} className="md:text-sm" />}
        </li>
    );
}
