"use client";

import { useMemo, useState } from "react";
import { Copy, FileText, Plus, Trash2, Type } from "lucide-react";
import { toast } from "sonner";
import { ChoiceList } from "@/components/targets/choice-list";
import { EmptyState } from "@/components/common/empty-state";
import { useConfirm } from "@/components/common/dialogs-provider";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Segmented } from "@/components/ui/segmented";
import { newId } from "@/lib/portals/blocks";
import { cleanPortalCss } from "@/lib/portals/custom-css";
import { menuItemSchema, type PortalDocument, type PortalMenuItem } from "@/lib/portals/document";
import { STARTER_LOOKS } from "@/lib/portals/starters";
import { contrast, SYSTEM_FONTS, type PortalTheme } from "@/lib/portals/style";
import { LANGUAGE_NAMES, languageLabel } from "@/lib/portals/text";
import { cn } from "@/lib/utils";
import { fileSize, portalApi, saidBy, type PortalAsset } from "../portal-api";
import { LookPreview } from "../look-preview";
import { AssetControl, AssetPicture, KIND_WORDS, UploadButton, type AssetKind } from "./assets";
import { EntryButtons, swapped } from "./block-settings";
import { useBuilder, useBuilderBase, useBuilderExtras } from "./builder-context";
import { ButtonsControl, ChoiceControl, COLOR_NAMES, Group, HexBox, NumberControl, PanelTop, Swatch, SwitchControl, TextControl } from "./controls";
import { LinkControl } from "./link-control";

// The left side of the builder, second half: what counts for the whole portal. Theme, menus, name and languages,
// own CSS and files.

const pairs = (entries: Record<string, string>) => Object.entries(entries).map(([value, label]) => ({ value, label }));

type ColorKey = keyof PortalTheme["colors"];
/** What each colour has to be read against. */
const AGAINST: Partial<Record<ColorKey, ColorKey[]>> = { text: ["background", "surface"], muted: ["background"], onPrimary: ["primary"], onAccent: ["accent"], primary: ["background"] };
const GOOD = 4.5;
function contrastWords(colors: PortalTheme["colors"], key: ColorKey): string | null {
    for (const other of AGAINST[key] ?? []) { const ratio = contrast(colors[key], colors[other]); if (ratio < GOOD) return `Hard to read on ${COLOR_NAMES[other].toLowerCase()}: ${ratio.toFixed(1)} to 1, ${GOOD} is needed`; }
    return null;
}
export function ThemePanel() {
    const { edit, readOnly } = useBuilderBase(), theme = useBuilder((state) => state.document.theme), { assets } = useBuilderExtras();
    const set = (change: Partial<PortalTheme>, group = Object.keys(change).join()) => edit((document) => ({ ...document, theme: { ...document.theme, ...change } }), { group: `theme.${group}` });
    const fonts = [...Object.entries(SYSTEM_FONTS).map(([value, font]) => ({ value, label: font.label })), ...assets.filter((asset) => asset.kind === "FONT").map((asset) => ({ value: `asset:${asset.id}`, label: asset.name }))];
    return (
        <>
            <PanelTop title="Theme" />
            <Group title="Start looks" open={false}>
                <p className="text-xs text-muted-foreground">Changes every colour, font and size at once. You can undo it.</p>
                <div className="grid grid-cols-2 gap-2">{STARTER_LOOKS.map((look) => <button key={look.key} type="button" disabled={readOnly} title={look.description} onClick={() => set(look.theme, "look")} className="overflow-hidden rounded-md border text-left hover:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"><LookPreview theme={look.theme} /><span className="block px-2 py-1 text-xs font-medium">{look.label}</span></button>)}</div>
            </Group>
            <Group title="Colours">
                <ul className="space-y-1">
                    {(Object.keys(theme.colors) as ColorKey[]).map((key) => {
                        const wrong = contrastWords(theme.colors, key);
                        return (
                            <li key={key}>
                                <Popover>
                                    <PopoverTrigger asChild><button type="button" disabled={readOnly} className="flex h-8 w-full items-center gap-2 rounded-md px-1.5 text-left text-xs hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"><Swatch color={theme.colors[key]} className="size-5" /><span className="min-w-0 flex-1 truncate">{COLOR_NAMES[key]}</span><span className="font-mono text-[11px] text-muted-foreground">{theme.colors[key]}</span></button></PopoverTrigger>
                                    <PopoverContent align="start" className="w-60 p-3"><HexBox label={COLOR_NAMES[key]} value={theme.colors[key]} onChange={(value) => set({ colors: { ...theme.colors, [key]: value } }, `colors.${key}`)} /></PopoverContent>
                                </Popover>
                                {wrong ? <p className="pb-1 pl-9 text-[11px] text-status-warning-foreground">{wrong}</p> : null}
                            </li>
                        );
                    })}
                </ul>
            </Group>
            <Group title="Fonts and sizes">
                <ChoiceControl label="Headings" value={theme.headingFont} choices={fonts} onChange={(font) => font && set({ headingFont: font })} disabled={readOnly} />
                <ChoiceControl label="Text" value={theme.bodyFont} choices={fonts} onChange={(font) => font && set({ bodyFont: font })} disabled={readOnly} />
                <p className="text-xs text-muted-foreground">These fonts are on people&apos;s devices already. Add your own under Files.</p>
                <NumberControl label="Text size" unit="px" value={theme.baseSize} optional={false} min={13} max={22} onChange={(baseSize) => set({ baseSize: baseSize! })} disabled={readOnly} inline />
                <NumberControl label="Step between headings" value={theme.scale} optional={false} min={1.05} max={1.6} onChange={(scale) => set({ scale: scale! })} disabled={readOnly} inline />
                <NumberControl label="Weight of headings" value={theme.headingWeight} optional={false} min={300} max={900} whole onChange={(headingWeight) => set({ headingWeight: headingWeight! })} disabled={readOnly} inline />
                <NumberControl label="Line height" value={theme.lineHeight} optional={false} min={1.2} max={2} onChange={(lineHeight) => set({ lineHeight: lineHeight! })} disabled={readOnly} inline />
            </Group>
            <Group title="Shapes" open={false}>
                <NumberControl label="Page width" unit="px" value={theme.contentWidth} optional={false} min={480} max={1920} whole onChange={(contentWidth) => set({ contentWidth: contentWidth! })} disabled={readOnly} inline />
                <NumberControl label="Step of spacing" unit="px" value={theme.spacing} optional={false} min={2} max={16} onChange={(spacing) => set({ spacing: spacing! })} disabled={readOnly} inline />
                <NumberControl label="Round corners" unit="px" value={theme.radius} optional={false} min={0} max={40} onChange={(radius) => set({ radius: radius! })} disabled={readOnly} inline />
                <ButtonsControl label="Shadow of cards" value={theme.shadow} clearable={false} choices={pairs({ none: "None", small: "Small", medium: "Medium", large: "Large" })} onChange={(shadow) => shadow && set({ shadow: shadow as PortalTheme["shadow"] })} disabled={readOnly} />
            </Group>
            <Group title="Buttons" open={false}>
                <ButtonsControl label="Size" value={theme.buttons.size} clearable={false} choices={pairs({ small: "Small", medium: "Medium", large: "Large" })} onChange={(size) => size && set({ buttons: { ...theme.buttons, size: size as "small" } })} disabled={readOnly} />
                <NumberControl label="Round corners" unit="px" value={theme.buttons.radius} optional={false} min={0} max={60} onChange={(radius) => set({ buttons: { ...theme.buttons, radius: radius! } })} disabled={readOnly} inline />
                <NumberControl label="Weight" value={theme.buttons.weight} optional={false} min={300} max={900} whole onChange={(weight) => set({ buttons: { ...theme.buttons, weight: weight! } })} disabled={readOnly} inline />
                <SwitchControl label="In capitals" value={theme.buttons.uppercase} onChange={(uppercase) => set({ buttons: { ...theme.buttons, uppercase } })} disabled={readOnly} />
            </Group>
            <Group title="Boxes to fill in" open={false}>
                <ButtonsControl label="Look" value={theme.fields.look} clearable={false} choices={pairs({ outline: "Line around", filled: "Filled", underline: "Line below" })} onChange={(look) => look && set({ fields: { ...theme.fields, look: look as "outline" } })} disabled={readOnly} />
                <NumberControl label="Round corners" unit="px" value={theme.fields.radius} optional={false} min={0} max={40} onChange={(radius) => set({ fields: { ...theme.fields, radius: radius! } })} disabled={readOnly} inline />
            </Group>
        </>
    );
}

type MenuKey = keyof PortalDocument["menus"];
type Leaf = Omit<PortalMenuItem, "items">;
const MENU_MOST: Record<MenuKey, number> = { header: 20, footer: 40, account: 20 };
const checkLabel = (text: string) => text.trim() ? null : "Give it a name";
export function MenusPanel() {
    const { edit, readOnly } = useBuilderBase(), menus = useBuilder((state) => state.document.menus), firstPage = useBuilder((state) => state.document.pages[0].id), [which, setWhich] = useState<MenuKey>("header"), [open, setOpen] = useState<string | null>(null);
    const list = menus[which], set = (items: PortalMenuItem[], group?: string) => edit((document) => ({ ...document, menus: { ...document.menus, [which]: items } }), group ? { group: `menu.${group}` } : undefined);
    const make = (): Leaf => ({ id: newId(), label: "New item", link: { to: "page", pageId: firstPage }, show: "always" });
    const editor = (item: Leaf, change: (next: Partial<Leaf>) => void) => (
        <div className="space-y-3 border-t p-2">
            <TextControl label="Words" value={item.label} max={80} check={checkLabel} onChange={(label) => change({ label })} disabled={readOnly} />
            <LinkControl label="Goes to" value={item.link} optional={false} onChange={(link) => link && change({ link })} disabled={readOnly} />
            <ChoiceControl label="Shown to" value={item.show} choices={pairs({ always: "Everyone", signed_in: "Signed-in people", signed_out: "People who aren't signed in" })} onChange={(show) => show && change({ show: show as Leaf["show"] })} disabled={readOnly} />
        </div>
    );
    const line = (item: Leaf, at: number, count: number, change: (next: Partial<Leaf>) => void, move: (step: -1 | 1) => void, remove: () => void) => (
        <div className="rounded-md border">
            <div className="flex items-center"><button type="button" aria-expanded={open === item.id} onClick={() => setOpen(open === item.id ? null : item.id)} className="h-8 min-w-0 flex-1 truncate rounded-md px-2 text-left text-xs hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{item.label}</button><EntryButtons name={item.label} first={!at} last={at === count - 1} disabled={readOnly} onMove={move} onRemove={remove} /></div>
            {open === item.id ? editor(item, change) : null}
        </div>
    );
    const replace = (at: number, next: PortalMenuItem, group?: string) => { if (menuItemSchema.safeParse(next).success) set(list.map((entry, index) => index === at ? next : entry), group); };
    return (
        <>
            <PanelTop title="Menus" action={<Button type="button" size="xs" variant="outline" disabled={readOnly || list.length >= MENU_MOST[which]} onClick={() => { const item = make(); set([...list, item]); setOpen(item.id); }}><Plus />Add item</Button>}>
                <Segmented label="Which menu" value={which} onChange={setWhich} className="w-full [&>button]:flex-1" options={[{ value: "header", label: "Top" }, { value: "footer", label: "Bottom" }, { value: "account", label: "Signed in" }]} />
            </PanelTop>
            <div className="space-y-1.5 p-3">
                {!list.length ? <EmptyState variant="inline" title="This menu is empty" description="A menu block on a page shows the items you add here." /> : null}
                {list.map((item, at) => (
                    <div key={item.id} className="space-y-1.5">
                        {line(item, at, list.length, (next) => replace(at, { ...item, ...next }, item.id), (step) => set(swapped(list, at, step)), () => set(list.filter((entry) => entry !== item)))}
                        {which === "account" ? null : <div className="ml-4 space-y-1.5">
                            {(item.items ?? []).map((inner, innerAt) => { const items = item.items!; return <div key={inner.id}>{line(inner, innerAt, items.length, (next) => replace(at, { ...item, items: items.map((entry) => entry === inner ? { ...inner, ...next } : entry) }, inner.id), (step) => replace(at, { ...item, items: swapped(items, innerAt, step) }), () => { const rest = items.filter((entry) => entry !== inner); const { items: _, ...bare } = item; replace(at, rest.length ? { ...item, items: rest } : bare); })}</div>; })}
                            {(open === item.id || item.items?.length) && (item.items?.length ?? 0) < 20 ? <Button type="button" size="xs" variant="ghost" disabled={readOnly} onClick={() => { const inner = make(); replace(at, { ...item, items: [...(item.items ?? []), inner] }); setOpen(inner.id); }}><Plus />Add under {item.label}</Button> : null}
                        </div>}
                    </div>
                ))}
            </div>
        </>
    );
}

export function SitePanel() {
    const { edit, readOnly, setUi } = useBuilderBase(), site = useBuilder((state) => state.document.site), languages = useBuilder((state) => state.document.languages), pages = useBuilder((state) => state.document.pages), parts = useBuilder((state) => state.document.parts);
    const headerPartId = useBuilder((state) => state.document.headerPartId), footerPartId = useBuilder((state) => state.document.footerPartId), confirm = useConfirm();
    const set = (change: Partial<PortalDocument["site"]>) => edit((document) => { const next: Record<string, unknown> = { ...document.site, ...change }; for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key]; return { ...document, site: next as PortalDocument["site"] }; }, { group: `site.${Object.keys(change).join()}` });
    const frame = (key: "headerPartId" | "footerPartId", id: string | undefined) => edit((document) => { const { [key]: _, ...rest } = document; return id ? { ...rest, [key]: id } : rest; });
    const all = Object.keys(LANGUAGE_NAMES).map((code) => ({ value: code, label: languageLabel(code) }));
    const analytics = (key: "ga" | "pixel", value: string) => { const next = { ...site.analytics, [key]: value.trim() || undefined }; if (!value.trim()) delete next[key]; set({ analytics: next }); };
    const setMain = async (main: string | undefined) => {
        if (!main || main === languages.main) return;
        if (!(await confirm({ title: `Is everything on the pages written in ${languageLabel(main)}?`, description: "The main language is the one the pages themselves are written in. This doesn't translate anything.", confirmLabel: "Change main language" }))) return;
        edit((document) => ({ ...document, languages: { main, others: document.languages.others.filter((code) => code !== main) } }));
    };
    return (
        <>
            <PanelTop title="Portal" />
            <Group title="Name and pictures">
                <TextControl label="Name" value={site.title} max={120} check={(text) => text.trim() ? null : "Give the portal a name"} onChange={(title) => set({ title })} disabled={readOnly} />
                <TextControl label="Description" help="For search engines, on pages without their own" value={site.description ?? ""} long max={320} onChange={(text) => set({ description: text.trim() ? text : undefined })} disabled={readOnly} />
                <AssetControl label="Logo" value={site.logoId} onChange={(logoId) => set({ logoId })} disabled={readOnly} />
                <AssetControl label="Small picture in the browser's tab" value={site.faviconId} onChange={(faviconId) => set({ faviconId })} disabled={readOnly} />
                <AssetControl label="Picture when it is shared" help="1200 by 630 fits best" value={site.shareImageId} onChange={(shareImageId) => set({ shareImageId })} disabled={readOnly} />
            </Group>
            <Group title="Top and bottom of every page">
                <ChoiceControl label="Top" value={headerPartId} none="None" choices={parts.map((part) => ({ value: part.id, label: part.name }))} onChange={(id) => frame("headerPartId", id)} disabled={readOnly} />
                <ChoiceControl label="Bottom" value={footerPartId} none="None" choices={parts.map((part) => ({ value: part.id, label: part.name }))} onChange={(id) => frame("footerPartId", id)} disabled={readOnly} />
            </Group>
            <Group title="Privacy">
                <ChoiceControl label="Privacy page" help="Linked wherever the portal asks for details" value={site.privacyPageId} none="None" choices={pages.filter((page) => page.kind === "PUBLIC").map((page) => ({ value: page.id, label: page.title }))} onChange={(privacyPageId) => set({ privacyPageId })} disabled={readOnly} />
                <TextControl label="Or an address elsewhere" value={site.privacyUrl ?? ""} placeholder="https://" check={(text) => !text.trim() || /^https:\/\/[^\s"'<>\\]+$/i.test(text.trim()) ? null : "Use an address that starts with https://"} onChange={(text) => set({ privacyUrl: text.trim() || undefined })} disabled={readOnly} />
            </Group>
            <Group title="Languages">
                <ChoiceControl label="Main language" help="The one the pages are written in" value={languages.main} choices={all} onChange={(main) => void setMain(main)} disabled={readOnly} />
                <div className="space-y-1"><p className="text-xs font-medium">Other languages</p><ChoiceList label="Other languages" placeholder="None" options={all.filter((entry) => entry.value !== languages.main).map((entry) => ({ id: entry.value, label: entry.label }))} value={languages.others} onChange={(others) => { if (!readOnly && others.length <= 12) edit((document) => ({ ...document, languages: { ...document.languages, others } })); }} /></div>
                {languages.others.length ? <Button type="button" size="xs" variant="outline" onClick={() => setUi({ middle: "translations" })}>Translate</Button> : null}
            </Group>
            <Group title="Counting visits" open={false}>
                <p className="text-xs text-muted-foreground">Only on pages for everyone, and only after the visitor agreed.</p>
                <TextControl label="Google Analytics ID" placeholder="G-XXXXXXX" value={site.analytics.ga ?? ""} check={(text) => !text.trim() || /^G-[A-Z0-9]{4,20}$/.test(text.trim()) ? null : "It looks like G-XXXXXXX"} onChange={(text) => analytics("ga", text)} disabled={readOnly} />
                <TextControl label="Meta Pixel ID" value={site.analytics.pixel ?? ""} check={(text) => !text.trim() || /^\d{8,20}$/.test(text.trim()) ? null : "It is a long number"} onChange={(text) => analytics("pixel", text)} disabled={readOnly} />
            </Group>
        </>
    );
}

export function CssPanel() {
    const { edit, readOnly } = useBuilderBase(), css = useBuilder((state) => state.document.site.css), problems = useMemo(() => cleanPortalCss(css).problems, [css]);
    return (
        <>
            <PanelTop title="Own CSS" />
            <div className="space-y-3 p-3">
                <TextControl label="CSS for this portal" value={css} long rows={22} mono max={60000} disabled={readOnly} onChange={(next) => edit((document) => ({ ...document, site: { ...document.site, css: next } }), { group: "site.css" })} help="It only counts inside the portal's pages. Colours of the theme are there as var(--p-primary), var(--p-text) and so on." />
                {problems.length ? <ul className="space-y-1 rounded-md border border-status-warning bg-status-warning/40 p-2 text-xs" aria-label="Left out of the CSS">{problems.map((problem, at) => <li key={at}>{problem}</li>)}</ul> : css.trim() ? <p className="text-xs text-muted-foreground">Everything in it is used.</p> : null}
            </div>
        </>
    );
}

export function FilesPanel() {
    const { portalId, readOnly, setAssets } = useBuilderBase(), { assets } = useBuilderExtras(), document = useBuilder((state) => state.document), confirm = useConfirm();
    const [kind, setKind] = useState<AssetKind>("IMAGE"), [open, setOpen] = useState<string | null>(null);
    const text = useMemo(() => JSON.stringify(document), [document]), list = assets.filter((asset) => asset.kind === kind);
    const change = async (asset: PortalAsset, next: { name?: string; alt?: string }) => {
        setAssets((all) => all.map((entry) => entry.id === asset.id ? { ...entry, ...next } : entry));
        try { await portalApi.changeAsset(portalId, asset.id, next); } catch (error) { setAssets((all) => all.map((entry) => entry.id === asset.id ? asset : entry)); toast.error(saidBy(error)); }
    };
    const remove = async (asset: PortalAsset) => {
        if (!(await confirm({ title: `Delete "${asset.name}"?`, confirmLabel: "Delete file", destructive: true }))) return;
        try { await portalApi.removeAsset(portalId, asset.id); setAssets((all) => all.filter((entry) => entry.id !== asset.id)); toast.success("File deleted"); } catch (error) { toast.error(saidBy(error)); }
    };
    return (
        <>
            <PanelTop title="Files" action={<UploadButton kind={kind} several />}><Segmented label="Kind of file" value={kind} onChange={setKind} className="w-full [&>button]:flex-1" options={[{ value: "IMAGE", label: "Pictures" }, { value: "FONT", label: "Fonts" }, { value: "DOCUMENT", label: "PDF files" }]} /></PanelTop>
            <p className="px-3 pt-2 text-xs text-muted-foreground">{KIND_WORDS[kind].hint}</p>
            {!list.length ? <EmptyState variant="inline" title={`No ${KIND_WORDS[kind].many} yet`} /> : (
                <ul className="space-y-1.5 p-3">
                    {list.map((asset) => {
                        const used = text.includes(asset.id);
                        return (
                            <li key={asset.id} className="rounded-md border">
                                <div className="flex items-center gap-1 pr-1">
                                    <button type="button" aria-expanded={open === asset.id} onClick={() => setOpen(open === asset.id ? null : asset.id)} className="flex min-w-0 flex-1 items-center gap-2 rounded-md p-1 text-left text-xs hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                                        {asset.kind === "IMAGE" ? <AssetPicture asset={asset} className="size-9 shrink-0 rounded" /> : <span className="flex size-9 shrink-0 items-center justify-center rounded bg-muted text-muted-foreground">{asset.kind === "FONT" ? <Type className="size-4" /> : <FileText className="size-4" />}</span>}
                                        <span className="min-w-0"><span className="block truncate font-medium">{asset.name}</span><span className="block truncate text-[11px] text-muted-foreground">{fileSize(asset.byteSize)}{asset.width ? `, ${asset.width} × ${asset.height}` : ""}{used ? "" : ", not used"}</span></span>
                                    </button>
                                    <Button type="button" size="icon-xs" variant="ghost" aria-label={`Delete ${asset.name}`} disabled={readOnly || used} title={used ? "It is used on a page" : undefined} onClick={() => void remove(asset)}><Trash2 /></Button>
                                </div>
                                {open === asset.id ? <div className="space-y-3 border-t p-2">
                                    <LateText label="Name" value={asset.name} max={160} needed disabled={readOnly} onSave={(name) => void change(asset, { name })} />
                                    {asset.kind === "IMAGE" ? <LateText label="Words for people who can't see it" value={asset.alt} max={300} disabled={readOnly} onSave={(alt) => void change(asset, { alt })} /> : null}
                                    {asset.kind === "IMAGE" ? <Button type="button" size="xs" variant="ghost" onClick={() => { navigator.clipboard?.writeText(`asset:${asset.id}`).then(() => toast.success("Copied, for your own HTML"), () => toast.error("Your browser didn't allow copying")); }}><Copy />Copy for own HTML</Button> : null}
                                </div> : null}
                            </li>
                        );
                    })}
                </ul>
            )}
        </>
    );
}
/** A box that is saved when it is left, for what isn't part of the draft. */
function LateText({ label, value, max, needed, disabled, onSave }: { label: string; value: string; max: number; needed?: boolean; disabled: boolean; onSave: (value: string) => void }) {
    const [text, setText] = useState(value);
    return <div onBlur={() => { const next = text.trim(); if (next !== value && (next || !needed)) onSave(next); }} className={cn(disabled && "opacity-70")}><TextControl label={label} value={text} max={max} onChange={setText} check={(next) => needed && !next.trim() ? "Give it a name" : null} disabled={disabled} /></div>;
}
