"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import { AlignCenter, AlignJustify, AlignLeft, AlignRight, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Italic, Link, Monitor, RotateCcw, Smartphone, Tablet, Underline, Unlink } from "lucide-react";
import { toast } from "sonner";
import { Segmented } from "@/components/ui/segmented";
import type { PortalNode } from "@/lib/portals/blocks";
import { changeNode } from "@/lib/portals/edit";
import type { NodeStyle, PortalTheme, StyleValues } from "@/lib/portals/style";
import { cn } from "@/lib/utils";
import { AssetControl } from "./assets";
import { useBuilder, useBuilderBase, useBuilderUi } from "./builder-context";
import { ButtonsControl, ChoiceControl, ColorControl, Group, NumberControl, SwitchControl, TextControl } from "./controls";
import { clearScreen, lookGroups, lookOf, screensWithOwnLook, setLook, setSide, setWhole, sideOf, SCREENS, type Counting, type Screen, type Side, type StyleKey } from "./look";

// How the selected block looks, per screen. What a phone or tablet doesn't set itself follows the larger screen, and
// the panel says so next to every value.

type Look = {
    node: PortalNode; style: NodeStyle | undefined; screen: Screen; theme: PortalTheme; readOnly: boolean;
    set: <K extends StyleKey>(key: K, value: StyleValues[K] | undefined) => void;
    change: (key: string, make: (style: NodeStyle | undefined) => NodeStyle | undefined) => void;
};
const LookContext = createContext<Look | null>(null);
const useLook = () => { const look = useContext(LookContext); if (!look) throw new Error("No block"); return look; };
const SCREEN_ICONS: Record<Screen, ReactNode> = { base: <Monitor />, tablet: <Tablet />, phone: <Smartphone /> };
const SCREEN_NAMES: Record<Screen, string> = { base: "laptop", tablet: "tablet", phone: "phone" };

/** The look copied last, on every screen; also from one page or portal to the next while the CRM stays open. */
let copiedLook: { style: NodeStyle | undefined } | null = null;
const plainButton = "text-xs text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";

/** Where a value comes from, and the way back to the larger screen or the theme. */
function Origin({ counting, onClear }: { counting: Counting<unknown>; onClear: () => void }) {
    const { screen, readOnly } = useLook();
    if (counting.own) return <button type="button" disabled={readOnly} onClick={onClear} className="inline-flex shrink-0 items-center gap-1 rounded text-[11px] text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" title={screen === "base" ? "Back to the theme" : "Follow the larger screen again"}><RotateCcw className="size-3" />Reset</button>;
    return counting.from && counting.from !== screen ? <span className="shrink-0 text-[11px] text-muted-foreground">from {SCREEN_NAMES[counting.from]}</span> : null;
}
/** One value of the look: what counts now and how to change it here. */
function useValue<K extends StyleKey>(key: K) {
    const { style, screen, set } = useLook(), counting = lookOf(style, screen, key);
    return { value: counting.value, own: counting.own ? counting.value : undefined, isOwn: counting.own, set: (value: StyleValues[K] | undefined) => set(key, value), aside: <Origin counting={counting} onClear={() => set(key, undefined)} /> };
}

export function LookPanel({ node }: { node: PortalNode }) {
    const { edit, readOnly, setUi } = useBuilderBase(), { screen } = useBuilderUi(), theme = useBuilder((state) => state.document.theme);
    const change: Look["change"] = (key, make) => edit((document) => changeNode(document, node.id, (current) => { const style = make(current.style); const { style: _, ...rest } = current; return style ? { ...rest, style } : rest; }), { group: `${node.id}.look.${screen}.${key}` });
    const look: Look = { node, style: node.style, screen, theme, readOnly, change, set: (key, value) => change(key, (style) => setLook(style, screen, key, value)) };
    const [, setCopies] = useState(0), groups = new Set(lookGroups(node.type)), own = screensWithOwnLook(node.style);
    return (
        <LookContext.Provider value={look}>
            <div className="space-y-1.5 border-b px-3 py-2">
                <Segmented label="Screen size" value={screen} onChange={(next) => setUi({ screen: next })} className="w-full [&>button]:flex-1" options={SCREENS.map((entry) => ({ value: entry.key, label: <span className={cn(own.includes(entry.key) && entry.key !== "base" && "underline decoration-primary decoration-2 underline-offset-4")}>{entry.label}</span>, icon: SCREEN_ICONS[entry.key] }))} />
                <p className="text-xs text-muted-foreground">{screen === "base" ? "Counts on every screen, unless a tablet or phone has its own." : screen === "tablet" ? "Follows the laptop. What you change here counts on tablets and phones." : "Follows the tablet and laptop. What you change here counts on phones only."}</p>
                {readOnly ? null : <div className="flex flex-wrap gap-x-3 gap-y-1">
                    <button type="button" onClick={() => { copiedLook = { style: node.style }; setCopies((now) => now + 1); toast.success("Look copied. Choose another block to put it on"); }} className={plainButton}>Copy this look</button>
                    {copiedLook && copiedLook.style !== node.style ? <button type="button" onClick={() => change("paste", () => copiedLook?.style)} className={plainButton}>Put the copied look here</button> : null}
                    {screen !== "base" && own.includes(screen) ? <button type="button" onClick={() => change("all", (style) => clearScreen(style, screen))} className={plainButton}>Reset everything on the {SCREEN_NAMES[screen]}</button> : null}
                </div>}
            </div>
            <Group title="Show"><ShowGroup /></Group>
            {groups.has("arrange") ? <Group title="Arrangement"><ArrangeGroup /></Group> : null}
            <Group title="Space"><SpaceGroup /></Group>
            <Group title="Size" open={false}><SizeGroup /></Group>
            {groups.has("picture") ? <Group title="Picture"><PictureGroup /></Group> : null}
            {groups.has("words") ? <Group title="Words" open={node.type === "heading" || node.type === "text"}><WordsGroup /></Group> : null}
            <Group title="Background" open={node.type === "section"}><BackgroundGroup /></Group>
            <Group title="Corners, line and shadow" open={false}><BorderGroup /></Group>
            {groups.has("cell") ? <Group title="Place in its row or grid" open={false}><CellGroup /></Group> : null}
            <Group title="When pointed at" open={false}><HoverGroup /></Group>
            <Group title="When it comes into view" open={false}><AnimationGroup /></Group>
        </LookContext.Provider>
    );
}

function ShowGroup() {
    const { screen, style, readOnly, change } = useLook(), hidden = useValue("hidden"), sticky = useValue("sticky");
    return <>
        <SwitchControl label={`Show on a ${SCREEN_NAMES[screen]}`} value={!hidden.value} onChange={(on) => hidden.set(on ? (screen === "base" ? undefined : false) : true)} disabled={readOnly} aside={hidden.aside} />
        <SwitchControl label="Dark" help="Turns the colours round for this block and what is in it, on every screen" value={!!style?.dark} onChange={(on) => change("dark", (current) => setWhole(current, "dark", on || undefined))} disabled={readOnly} />
        <SwitchControl label="Stays on top while scrolling" value={!!sticky.value} onChange={(on) => sticky.set(on ? true : screen === "base" ? undefined : false)} disabled={readOnly} aside={sticky.aside} />
    </>;
}

const SIDES: Array<{ side: Side; label: string }> = [{ side: "top", label: "Top" }, { side: "right", label: "Right" }, { side: "bottom", label: "Bottom" }, { side: "left", label: "Left" }];
function SidesControl({ box, label }: { box: "padding" | "margin"; label: string }) {
    const { style, screen, change, readOnly } = useLook(), [together, setTogether] = useState(false);
    const values = Object.fromEntries(SIDES.map(({ side }) => [side, sideOf(style, screen, box, side)])) as Record<Side, Counting<number>>;
    const put = (sides: Side[], value: number | undefined) => change(`${box}.${sides.join()}`, (current) => setSide(current, screen, box, sides, value));
    const all: Counting<unknown> = { value: undefined, own: SIDES.some(({ side }) => values[side].own), from: SIDES.map(({ side }) => values[side].from).find((from) => from && from !== screen) ?? null };
    return (
        <div role="group" aria-label={label}>
            <div className="mb-1 flex items-center justify-between gap-2"><span className="text-xs font-medium">{label}</span><Origin counting={all} onClear={() => put(SIDES.map(({ side }) => side), undefined)} /></div>
            <div className="flex items-end gap-1">
                {SIDES.map(({ side, label: name }) => (
                    <div key={side} className="min-w-0 flex-1 text-center">
                        <NumberControl label={`${label}, ${name.toLowerCase()}`} quiet value={values[side].own ? values[side].value : undefined} inherited={values[side].value} min={box === "margin" ? -400 : 0} max={400} disabled={readOnly} onChange={(value) => put(together ? SIDES.map((entry) => entry.side) : [side], value)} />
                        <span className="text-[11px] text-muted-foreground" aria-hidden>{name}</span>
                    </div>
                ))}
                <button type="button" aria-pressed={together} aria-label="Change all four together" title="Change all four together" onClick={() => setTogether(!together)} className={cn("mb-4 flex h-8 w-7 shrink-0 items-center justify-center rounded-md hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", together ? "text-primary" : "text-muted-foreground")}>{together ? <Link className="size-3.5" /> : <Unlink className="size-3.5" />}</button>
            </div>
        </div>
    );
}
const SpaceGroup = () => <><SidesControl box="padding" label="Space inside (px)" /><SidesControl box="margin" label="Space outside (px)" /></>;

const LENGTHS = [{ value: "px", label: "Pixels" }, { value: "%", label: "Share (%)" }, { value: "full", label: "All of it" }, { value: "fit", label: "As its content" }, { value: "auto", label: "By itself" }];
function LengthControl({ name, label }: { name: "width" | "maxWidth" | "height"; label: string }) {
    const { readOnly } = useLook(), { value, isOwn, set, aside } = useValue(name);
    const kind = value === undefined ? undefined : typeof value === "number" ? "px" : value.endsWith("%") ? "%" : value, number = typeof value === "number" ? value : value?.endsWith("%") ? Number(value.slice(0, -1)) : undefined;
    return (
        <div className="flex items-end gap-1.5">
            <div className="min-w-0 flex-1"><ChoiceControl label={label} aside={aside} value={kind} choices={LENGTHS} none="Not set" disabled={readOnly} onChange={(next) => set(next === undefined ? undefined : next === "px" ? 320 : next === "%" ? "50%" : next as "full" | "fit" | "auto")} /></div>
            {kind === "px" || kind === "%" ? <div className="w-20 shrink-0"><NumberControl label={`${label}, number`} quiet value={isOwn ? number : undefined} inherited={number} min={kind === "%" ? 1 : 0} max={kind === "%" ? 100 : 2400} disabled={readOnly} onChange={(next) => set(next === undefined ? undefined : kind === "%" ? `${next}%` : next)} /></div> : null}
        </div>
    );
}
function SizeGroup() {
    const { readOnly } = useLook(), minHeight = useValue("minHeight"), overflow = useValue("overflow");
    return <>
        <LengthControl name="width" label="Width" /><LengthControl name="maxWidth" label="At most this wide" /><LengthControl name="height" label="Height" />
        <NumberControl label="At least this high" value={minHeight.own} inherited={minHeight.value} onChange={minHeight.set} min={0} max={1600} unit="px" disabled={readOnly} aside={minHeight.aside} />
        <SwitchControl label="Cut off what sticks out" value={overflow.value === "hidden"} onChange={(on) => overflow.set(on ? "hidden" : "visible")} disabled={readOnly} aside={overflow.aside} />
    </>;
}

const COLUMN_CHOICES = ["1", "2", "3", "4", "1 2", "2 1", "1 1 2", "1 2 1"].map((value) => ({ value, label: value.includes(" ") ? value.replace(/ /g, " : ") : value }));
const PLACES = [{ value: "start", label: "Start" }, { value: "center", label: "Middle" }, { value: "end", label: "End" }];
function ArrangeGroup() {
    const { node, screen, readOnly } = useLook(), direction = useValue("direction"), gap = useValue("gap"), align = useValue("align"), justify = useValue("justify"), wrap = useValue("wrap"), columns = useValue("columns");
    const grid = node.type === "columns" || node.type === "grid", asText = columns.value === undefined ? undefined : typeof columns.value === "number" ? String(columns.value) : columns.value.join(" ");
    const stackOn = node.type === "columns" ? node.props.stackOn ?? "phone" : "never", stacked = !columns.isOwn && ((screen === "phone" && stackOn !== "never" && columns.value !== 1) || (screen === "tablet" && stackOn === "tablet"));
    const read = (text: string) => { const parts = text.trim().split(/[\s:]+/).map(Number); return parts.length === 1 ? parts[0] : parts; };
    return <>
        {grid ? <>
            <ButtonsControl label="Columns" help={stacked ? "They stand under each other here. Choose a number to change that." : undefined} value={asText} own={columns.isOwn} choices={COLUMN_CHOICES} onChange={(next) => columns.set(next === undefined ? undefined : read(next))} disabled={readOnly} aside={columns.aside} />
            <TextControl label="Own widths" help="Widths compared with each other, such as 1 3 1" value={Array.isArray(columns.value) ? columns.value.join(" ") : ""} disabled={readOnly} onChange={(text) => columns.set(text.trim() ? read(text) : undefined)} check={(text) => !text.trim() || (/^\s*(?:\d{1,2}(?:\.\d+)?[\s:]*){1,12}$/.test(text) && [read(text)].flat().every((part) => part > 0 && part <= 12)) ? null : "Numbers from 0.1 to 12 with spaces between"} />
        </> : <ButtonsControl label="Blocks go" value={direction.value} own={direction.isOwn} onChange={(next) => direction.set(next as StyleValues["direction"])} disabled={readOnly} aside={direction.aside}
            choices={[{ value: "column", label: "Down", icon: <ArrowDown /> }, { value: "row", label: "To the side", icon: <ArrowRight /> }, { value: "column-reverse", label: "Up", icon: <ArrowUp /> }, { value: "row-reverse", label: "To the side, last one first", icon: <ArrowLeft /> }]} />}
        <NumberControl label="Space between" value={gap.own} inherited={gap.value} onChange={gap.set} min={0} max={200} unit="px" disabled={readOnly} aside={gap.aside} />
        <ButtonsControl label="Across" value={align.value} own={align.isOwn} choices={[...PLACES, { value: "stretch", label: "Stretch" }]} onChange={(next) => align.set(next as StyleValues["align"])} disabled={readOnly} aside={align.aside} />
        <ButtonsControl label="Along" value={justify.value} own={justify.isOwn} choices={[...PLACES, { value: "between", label: "Apart" }, { value: "around", label: "Spread" }]} onChange={(next) => justify.set(next as StyleValues["justify"])} disabled={readOnly} aside={justify.aside} />
        {grid ? null : <SwitchControl label="Go on in a new line when full" value={!!wrap.value} onChange={wrap.set} disabled={readOnly} aside={wrap.aside} />}
    </>;
}
function CellGroup() {
    const { readOnly } = useLook(), selfAlign = useValue("selfAlign"), span = useValue("span"), grow = useValue("grow"), order = useValue("order");
    return <>
        <ButtonsControl label="Place across" value={selfAlign.value} own={selfAlign.isOwn} choices={[...PLACES, { value: "stretch", label: "Stretch" }]} onChange={(next) => selfAlign.set(next as StyleValues["selfAlign"])} disabled={readOnly} aside={selfAlign.aside} />
        <NumberControl label="Takes this many columns" value={span.own} inherited={span.value} onChange={span.set} min={1} max={12} whole disabled={readOnly} aside={span.aside} />
        <SwitchControl label="Takes the space that is left" value={!!grow.value} onChange={(on) => grow.set(on)} disabled={readOnly} aside={grow.aside} />
        <NumberControl label="Order" help="A lower number comes first; useful to put a picture above the words on a phone" value={order.own} inherited={order.value} onChange={order.set} min={-20} max={20} whole disabled={readOnly} aside={order.aside} />
    </>;
}

const WEIGHTS = [["300", "Light"], ["400", "Normal"], ["500", "Medium"], ["600", "Half bold"], ["700", "Bold"], ["800", "Extra bold"]].map(([value, label]) => ({ value, label }));
function WordsGroup() {
    const { theme, readOnly } = useLook(), color = useValue("color"), font = useValue("font"), size = useValue("fontSize"), weight = useValue("fontWeight"), height = useValue("lineHeight"), letters = useValue("letterSpacing"), place = useValue("textAlign"), italic = useValue("italic"), upper = useValue("uppercase"), under = useValue("underline");
    return <>
        <ButtonsControl label="Lines up" value={place.value} own={place.isOwn} onChange={(next) => place.set(next as StyleValues["textAlign"])} disabled={readOnly} aside={place.aside} choices={[{ value: "start", label: "Start", icon: <AlignLeft /> }, { value: "center", label: "Middle", icon: <AlignCenter /> }, { value: "end", label: "End", icon: <AlignRight /> }, { value: "justify", label: "Both sides", icon: <AlignJustify /> }]} />
        <ColorControl label="Colour" value={color.own} inherited={color.value} onChange={(next) => color.set(next as StyleValues["color"])} theme={theme} disabled={readOnly} aside={color.aside} />
        <div className="grid grid-cols-2 gap-2">
            <NumberControl label="Size (px)" value={size.own} inherited={size.value} onChange={size.set} min={8} max={160} disabled={readOnly} aside={size.aside} />
            <ChoiceControl label="Weight" value={weight.value?.toString()} choices={WEIGHTS} none="Theme" onChange={(next) => weight.set(next ? Number(next) : undefined)} disabled={readOnly} />
            <NumberControl label="Line height" value={height.own} inherited={height.value} onChange={height.set} min={0.8} max={3} disabled={readOnly} aside={height.aside} />
            <NumberControl label="Letter space (px)" value={letters.own} inherited={letters.value} onChange={letters.set} min={-5} max={20} disabled={readOnly} aside={letters.aside} />
        </div>
        <ChoiceControl label="Font" value={font.value} choices={[{ value: "body", label: "The text font" }, { value: "heading", label: "The heading font" }]} none="From the theme" onChange={(next) => font.set(next as StyleValues["font"])} disabled={readOnly} aside={font.aside} />
        <div role="group" aria-label="Style of the words" className="flex gap-1">
            {([["Italic", italic, <Italic key="i" />], ["Underlined", under, <Underline key="u" />], ["Capitals", upper, <span key="a">AA</span>]] as const).map(([name, one, icon]) => <button key={name} type="button" title={name} aria-label={name} aria-pressed={!!one.value} disabled={readOnly} onClick={() => one.set(one.value ? (one.isOwn ? undefined : false) : true)} className={cn("inline-flex h-7 min-w-8 items-center justify-center rounded-md border px-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-3.5", one.value ? "border-primary bg-selected text-primary" : "text-muted-foreground hover:bg-muted")}>{icon}</button>)}
        </div>
    </>;
}

const POSITIONS = [["center", "Middle"], ["top", "Top"], ["bottom", "Bottom"], ["left", "Left"], ["right", "Right"]].map(([value, label]) => ({ value, label }));
function BackgroundGroup() {
    const { theme, readOnly } = useLook(), color = useValue("background"), gradient = useValue("gradient"), image = useValue("backgroundImage");
    return <>
        <ColorControl label="Colour" value={color.own} inherited={color.value} onChange={(next) => color.set(next as StyleValues["background"])} theme={theme} disabled={readOnly} aside={color.aside} />
        <SwitchControl label="Runs from one colour to another" value={!!gradient.value} onChange={(on) => gradient.set(on ? { from: "primary", to: "accent", angle: 135 } : undefined)} disabled={readOnly || (!!gradient.value && !gradient.isOwn)} aside={gradient.aside} />
        {gradient.value ? <div className="space-y-2 border-l-2 pl-2.5">
            <ColorControl label="From" value={gradient.value.from} onChange={(from) => gradient.set({ ...gradient.value!, from: (from ?? "primary") as never })} theme={theme} disabled={readOnly} />
            <ColorControl label="To" value={gradient.value.to} onChange={(to) => gradient.set({ ...gradient.value!, to: (to ?? "accent") as never })} theme={theme} disabled={readOnly} />
            <NumberControl label="Direction" unit="degrees" value={gradient.value.angle} optional={false} min={0} max={360} onChange={(angle) => gradient.set({ ...gradient.value!, angle: angle ?? 0 })} disabled={readOnly} inline />
        </div> : null}
        <AssetControl label="Picture behind it" value={image.value?.assetId} onChange={(assetId) => image.set(assetId ? { fit: "cover", position: "center", ...image.value, assetId } : undefined)} disabled={readOnly} />
        {image.value ? <div className="space-y-2 border-l-2 pl-2.5">
            <ChoiceControl label="Fills" value={image.value.fit} choices={[{ value: "cover", label: "All of it, edges cut" }, { value: "contain", label: "Whole picture" }, { value: "repeat", label: "Repeats" }]} onChange={(fit) => image.set({ ...image.value!, fit: fit as "cover" })} disabled={readOnly} />
            <ChoiceControl label="Keeps in view" value={image.value.position} choices={POSITIONS} onChange={(position) => image.set({ ...image.value!, position: position as "center" })} disabled={readOnly} />
            <ColorControl label="Tint over it" value={image.value.overlay} onChange={(overlay) => { const { overlay: _, overlayOpacity, ...rest } = image.value!; image.set(overlay ? { ...rest, overlay: overlay as never, overlayOpacity: overlayOpacity ?? 0.5 } : rest); }} theme={theme} disabled={readOnly} />
            {image.value.overlay ? <NumberControl label="Strength of the tint" unit="%" value={Math.round((image.value.overlayOpacity ?? 0.5) * 100)} optional={false} min={0} max={100} onChange={(share) => image.set({ ...image.value!, overlayOpacity: (share ?? 50) / 100 })} disabled={readOnly} inline /> : null}
        </div> : null}
    </>;
}
const SHADOW_CHOICES = [["none", "None"], ["small", "Small"], ["medium", "Medium"], ["large", "Large"]].map(([value, label]) => ({ value, label }));
function BorderGroup() {
    const { theme, readOnly } = useLook(), radius = useValue("radius"), shadow = useValue("shadow"), border = useValue("border"), opacity = useValue("opacity"), line = border.value;
    return <>
        <NumberControl label="Round corners" value={radius.own} inherited={radius.value} onChange={radius.set} min={0} max={200} unit="px" disabled={readOnly} aside={radius.aside} />
        <ButtonsControl label="Shadow" value={shadow.value} own={shadow.isOwn} choices={SHADOW_CHOICES} onChange={(next) => shadow.set(next as StyleValues["shadow"])} disabled={readOnly} aside={shadow.aside} />
        <SwitchControl label="Line around it" value={!!line && line.width > 0} onChange={(on) => border.set(on ? { width: 1, color: "border", style: "solid" } : border.isOwn ? undefined : { width: 0, color: "border", style: "solid" })} disabled={readOnly} aside={border.aside} />
        {line && line.width > 0 ? <div className="space-y-2 border-l-2 pl-2.5">
            <NumberControl label="Thickness" unit="px" value={line.width} optional={false} min={0} max={20} onChange={(width) => border.set({ ...line, width: width ?? 1 })} disabled={readOnly} inline />
            <ColorControl label="Colour of the line" value={line.color} onChange={(color) => border.set({ ...line, color: (color ?? "border") as never })} theme={theme} disabled={readOnly} />
            <ChoiceControl label="Kind of line" value={line.style} choices={[{ value: "solid", label: "Line" }, { value: "dashed", label: "Dashes" }, { value: "dotted", label: "Dots" }]} onChange={(style) => border.set({ ...line, style: style as "solid" })} disabled={readOnly} />
            <div role="group" aria-label="Sides with a line" className="flex gap-1">{SIDES.map(({ side, label }) => { const on = !line.sides?.length || line.sides.includes(side); return <button key={side} type="button" aria-pressed={on} disabled={readOnly} onClick={() => { const now = line.sides?.length ? line.sides : SIDES.map((entry) => entry.side), next = on ? now.filter((entry) => entry !== side) : [...now, side]; const { sides: _, ...rest } = line; border.set(next.length === 4 || !next.length ? rest : { ...rest, sides: next }); }} className={cn("h-7 flex-1 rounded-md border text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", on ? "border-primary bg-selected text-primary" : "text-muted-foreground hover:bg-muted")}>{label}</button>; })}</div>
        </div> : null}
        <NumberControl label="Strength" help="100 is solid, 0 can't be seen" unit="%" value={opacity.own === undefined ? undefined : Math.round(opacity.own * 100)} inherited={opacity.value === undefined ? 100 : Math.round(opacity.value * 100)} min={0} max={100} onChange={(share) => opacity.set(share === undefined ? undefined : share / 100)} disabled={readOnly} aside={opacity.aside} />
    </>;
}
function PictureGroup() {
    const { readOnly } = useLook(), fit = useValue("fit"), aspect = useValue("aspect");
    return <>
        <ChoiceControl label="Shape" value={aspect.value} none="Its own" choices={[["1/1", "Square"], ["4/3", "4 : 3"], ["3/2", "3 : 2"], ["16/9", "Wide, 16 : 9"], ["21/9", "Very wide, 21 : 9"], ["3/4", "Tall, 3 : 4"], ["9/16", "Very tall, 9 : 16"]].map(([value, label]) => ({ value, label }))} onChange={(next) => aspect.set(next as StyleValues["aspect"])} disabled={readOnly} aside={aspect.aside} />
        <ChoiceControl label="In that shape" value={fit.value} none="Not set" choices={[{ value: "cover", label: "Fill it, edges cut" }, { value: "contain", label: "Show the whole picture" }]} onChange={(next) => fit.set(next as StyleValues["fit"])} disabled={readOnly} aside={fit.aside} />
    </>;
}

type Hover = NonNullable<NodeStyle["hover"]>;
function HoverGroup() {
    const { style, theme, readOnly, change } = useLook(), hover: Hover = style?.hover ?? {};
    const set = (next: Partial<Hover>) => change("hover", (current) => setWhole(current, "hover", { ...current?.hover, ...next }));
    return <>
        <p className="text-xs text-muted-foreground">With a mouse, on every screen size.</p>
        <ColorControl label="Background" value={hover.background} onChange={(background) => set({ background: background as Hover["background"] })} theme={theme} disabled={readOnly} />
        <ColorControl label="Colour of the words" value={hover.color} onChange={(color) => set({ color: color as Hover["color"] })} theme={theme} disabled={readOnly} />
        <ButtonsControl label="Shadow" value={hover.shadow} choices={SHADOW_CHOICES} onChange={(shadow) => set({ shadow: shadow as Hover["shadow"] })} disabled={readOnly} />
        <SwitchControl label="Lifts a little" value={!!hover.lift} onChange={(on) => set({ lift: on || undefined })} disabled={readOnly} />
        <SwitchControl label="Grows a little" value={!!hover.zoom} onChange={(on) => set({ zoom: on || undefined })} disabled={readOnly} />
        <SwitchControl label="Underlined" value={!!hover.underline} onChange={(on) => set({ underline: on || undefined })} disabled={readOnly} />
    </>;
}
function AnimationGroup() {
    const { style, readOnly, change } = useLook();
    return <ChoiceControl label="Movement" help="Not shown here, and never to people who asked their device for less movement" value={style?.animation === "none" ? undefined : style?.animation} none="None" choices={[["fade", "Fades in"], ["rise", "Comes up"], ["slide-left", "Slides in from the right"], ["slide-right", "Slides in from the left"], ["zoom", "Grows"]].map(([value, label]) => ({ value, label }))} onChange={(next) => change("animation", (current) => setWhole(current, "animation", next as NodeStyle["animation"]))} disabled={readOnly} />;
}
