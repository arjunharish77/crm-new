"use client";

import { useId, useState, type ReactNode } from "react";
import { ChevronDown, RotateCcw } from "lucide-react";
import { HexColorPicker } from "react-colorful";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { HEX, type ColorToken, type PortalTheme } from "@/lib/portals/style";
import { cn } from "@/lib/utils";

// The small controls of the builder's panels. Each keeps what is typed to itself while it can't be used, says what is
// wrong, and only hands on values the document may hold.

type LabelProps = { label: string; help?: string; /** Shown in the label's place for screen readers only. */ quiet?: boolean };

export function Labelled({ id, label, help, quiet, error, aside, inline, children }: LabelProps & { id: string; error?: string | null; aside?: ReactNode; inline?: boolean; children: ReactNode }) {
    return (
        <div className="min-w-0 space-y-1">
            <div className={cn(inline && "flex min-h-8 items-center justify-between gap-3")}>
                <div className={cn("flex min-w-0 items-center justify-between gap-2", !inline && !quiet && "mb-1", quiet && "sr-only")}>
                    <label htmlFor={id} className="min-w-0 text-xs font-medium">{label}</label>
                    {aside}
                </div>
                {children}
            </div>
            {error ? <p id={`${id}-error`} className="text-xs text-destructive">{error}</p> : null}
            {help ? <p id={`${id}-help`} className="text-xs text-muted-foreground">{help}</p> : null}
        </div>
    );
}
const describedBy = (id: string, error: string | null | undefined, help: string | undefined) => [error ? `${id}-error` : "", help ? `${id}-help` : ""].filter(Boolean).join(" ") || undefined;

/** What is typed is what is shown while the box has the focus: a cleaned value from the server never moves the caret. */
export function TextControl({ label, help, quiet, value, onChange, check, long, rows, max, placeholder, disabled, mono, aside, prefix }: LabelProps & {
    value: string; onChange: (value: string) => void; check?: (value: string) => string | null; long?: boolean; rows?: number; max?: number; placeholder?: string; disabled?: boolean; mono?: boolean; aside?: ReactNode; prefix?: string;
}) {
    const id = useId(), [draft, setDraft] = useState<string | null>(null);
    const shown = draft ?? value, error = draft !== null && draft !== value ? check?.(draft) ?? null : null;
    const props = {
        id, value: shown, placeholder, disabled, maxLength: max, "aria-invalid": error ? true : undefined, "aria-describedby": describedBy(id, error, help),
        onFocus: () => setDraft((current) => current ?? value),
        onBlur: () => { if (!error) setDraft(null); },
        onChange: (event: { target: { value: string } }) => { const next = event.target.value; setDraft(next); if (!check?.(next)) onChange(next); },
    };
    return (
        <Labelled id={id} label={label} help={help} quiet={quiet} error={error} aside={aside}>
            {long
                ? <Textarea {...props} style={{ minHeight: `calc(${rows ?? 2}lh + 14px)` }} className={cn("text-sm", mono && "font-mono text-xs md:text-xs")} spellCheck={!mono} />
                : prefix
                    ? <div className="flex items-center gap-1"><span className="shrink-0 text-xs text-muted-foreground">{prefix}</span><Input {...props} className={cn("md:text-sm", mono && "font-mono")} /></div>
                    : <Input {...props} className={cn("md:text-sm", mono && "font-mono")} />}
        </Labelled>
    );
}

export function NumberControl({ label, help, quiet, value, inherited, onChange, min, max, whole, unit, optional = true, disabled, aside, inline }: LabelProps & {
    value: number | undefined; /** What counts when nothing is set here. */ inherited?: number; onChange: (value: number | undefined) => void; min?: number; max?: number; whole?: boolean; unit?: string; optional?: boolean; disabled?: boolean; aside?: ReactNode; inline?: boolean;
}) {
    const id = useId(), [draft, setDraft] = useState<string | null>(null);
    const read = (text: string): { value?: number; error?: string } => {
        if (!text.trim()) return optional ? {} : { error: "Enter a number" };
        const number = Number(text.replace(",", "."));
        if (!Number.isFinite(number) || (whole && !Number.isInteger(number))) return { error: whole ? "Enter a whole number" : "Enter a number" };
        if (min !== undefined && number < min) return { error: `${min} or more` };
        if (max !== undefined && number > max) return { error: `${max} or less` };
        return { value: number };
    };
    const error = draft !== null ? read(draft).error ?? null : null;
    return (
        <Labelled id={id} label={label} help={help} quiet={quiet} error={error} aside={aside} inline={inline}>
            <div className={cn("flex items-center gap-1.5", inline && "w-28 shrink-0")}>
                <Input
                    id={id} inputMode="decimal" value={draft ?? value?.toString() ?? ""} placeholder={inherited?.toString()} disabled={disabled} aria-invalid={error ? true : undefined} aria-describedby={describedBy(id, error, help)} className="px-2 tabular-nums md:text-sm"
                    onFocus={(event) => { setDraft((current) => current ?? value?.toString() ?? ""); event.target.select(); }}
                    onBlur={() => setDraft(null)}
                    onChange={(event) => { setDraft(event.target.value); const next = read(event.target.value); if (!next.error) onChange(next.value); }}
                    onKeyDown={(event) => {
                        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                        event.preventDefault();
                        const step = (event.shiftKey ? 10 : 1) * (event.key === "ArrowUp" ? 1 : -1), from = value ?? inherited ?? min ?? 0;
                        const next = Math.min(max ?? Infinity, Math.max(min ?? -Infinity, Math.round((from + step) * 100) / 100));
                        setDraft(String(next)); onChange(next);
                    }}
                />
                {unit ? <span className="shrink-0 text-xs text-muted-foreground">{unit}</span> : null}
            </div>
        </Labelled>
    );
}

export const NONE = "__none";
export function ChoiceControl({ label, help, quiet, value, onChange, choices, none, placeholder, disabled, aside, inline }: LabelProps & {
    value: string | undefined; onChange: (value: string | undefined) => void; choices: ReadonlyArray<{ value: string; label: string }>;
    /** Words for "nothing chosen", when that is allowed. */ none?: string; placeholder?: string; disabled?: boolean; aside?: ReactNode; inline?: boolean;
}) {
    const id = useId(), gone = value !== undefined && value !== "" && !choices.some((choice) => choice.value === value);
    return (
        <Labelled id={id} label={label} help={help} quiet={quiet} aside={aside} inline={inline}>
            <Select value={value || (none ? NONE : "")} onValueChange={(next) => onChange(next === NONE ? undefined : next)} disabled={disabled}>
                <SelectTrigger id={id} className={cn(inline ? "w-36 shrink-0" : "w-full")} aria-describedby={describedBy(id, null, help)}><SelectValue placeholder={placeholder ?? "Choose"} /></SelectTrigger>
                <SelectContent position="popper">
                    {none ? <SelectItem value={NONE}>{none}</SelectItem> : null}
                    {gone ? <SelectItem value={value!}>Not there any more</SelectItem> : null}
                    {choices.map((choice) => <SelectItem key={choice.value} value={choice.value}>{choice.label}</SelectItem>)}
                </SelectContent>
            </Select>
        </Labelled>
    );
}

export function SwitchControl({ label, help, value, onChange, disabled, aside }: LabelProps & { value: boolean; onChange: (value: boolean) => void; disabled?: boolean; aside?: ReactNode }) {
    const id = useId();
    return (
        <Labelled id={id} label={label} help={help} inline aside={aside}>
            <Switch id={id} size="sm" checked={value} onCheckedChange={onChange} disabled={disabled} aria-describedby={describedBy(id, null, help)} />
        </Labelled>
    );
}

/** A few choices as buttons with a word or an icon; pressing the chosen one again clears it when that is allowed. */
export function ButtonsControl({ label, help, value, own = true, onChange, choices, clearable = true, disabled, aside }: LabelProps & {
    value: string | undefined; /** False: what is marked comes from a larger screen. */ own?: boolean; onChange: (value: string | undefined) => void;
    choices: ReadonlyArray<{ value: string; label: string; icon?: ReactNode }>; clearable?: boolean; disabled?: boolean; aside?: ReactNode;
}) {
    const id = useId();
    return (
        <Labelled id={id} label={label} help={help} aside={aside}>
            <div id={id} role="group" aria-label={label} className="flex min-w-0 flex-wrap gap-1">
                {choices.map((choice) => {
                    const on = value === choice.value;
                    return (
                        <button
                            key={choice.value} type="button" aria-pressed={on} aria-label={choice.icon ? choice.label : undefined} title={choice.label} disabled={disabled} onClick={() => onChange(on && own && clearable ? undefined : choice.value)}
                            className={cn("inline-flex h-7 min-w-7 items-center justify-center rounded-md border px-1.5 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 [&_svg]:size-3.5", on ? own ? "border-primary bg-selected text-primary" : "border-dashed border-border-strong bg-muted" : "text-muted-foreground hover:bg-muted hover:text-foreground")}
                        >{choice.icon ?? choice.label}</button>
                    );
                })}
            </div>
        </Labelled>
    );
}

export const COLOR_NAMES: Record<ColorToken, string> = {
    primary: "Main colour", onPrimary: "Words on the main colour", accent: "Second colour", onAccent: "Words on the second colour", text: "Text", muted: "Quiet text", background: "Background", surface: "Second background",
    border: "Lines", success: "Good", warning: "Careful", danger: "Problem", transparent: "None (see-through)",
};
/** The one place a colour outside the CRM's own is drawn: it is the portal's colour, not the CRM's. */
export const Swatch = ({ color, className }: { color: string | null; className?: string }) => (
    <span aria-hidden className={cn("size-4 shrink-0 rounded border border-border-strong", !color && "bg-[linear-gradient(135deg,transparent_46%,var(--destructive)_46%,var(--destructive)_54%,transparent_54%)]", className)} style={color ? { backgroundColor: color } : undefined} />
);
export function HexBox({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
    return (
        <div className="space-y-2">
            <HexColorPicker color={value} onChange={onChange} style={{ width: "100%", height: 130 }} aria-label={label} />
            <TextControl label={label} quiet value={value} onChange={(next) => onChange(next.trim())} check={(next) => HEX.test(next.trim()) ? null : "Use a colour such as #1a2b3c"} max={9} mono />
        </div>
    );
}
export function ColorControl({ label, help, value, inherited, onChange, theme, disabled, aside }: LabelProps & { value: string | undefined; inherited?: string; onChange: (value: string | undefined) => void; theme: PortalTheme; disabled?: boolean; aside?: ReactNode }) {
    const id = useId(), counting = value ?? inherited;
    const paint = (color: string | undefined) => !color || color === "transparent" ? null : color.startsWith("#") ? color : theme.colors[color as keyof PortalTheme["colors"]] ?? null;
    const words = (color: string) => color.startsWith("#") ? color : COLOR_NAMES[color as ColorToken] ?? color;
    return (
        <Labelled id={id} label={label} help={help} aside={aside}>
            <Popover>
                <PopoverTrigger asChild>
                    <Button id={id} type="button" variant="outline" disabled={disabled} className="w-full justify-start gap-2 px-2 font-normal" aria-label={`${label}: ${counting ? words(counting) : "from the theme"}`}>
                        <Swatch color={paint(counting)} /><span className={cn("min-w-0 truncate text-xs", !value && "text-muted-foreground")}>{counting ? words(counting) : "From the theme"}</span>
                    </Button>
                </PopoverTrigger>
                <PopoverContent align="start" className="w-64 space-y-3 p-3">
                    <div className="space-y-1.5">
                        <p className="text-xs font-medium">Colours of the theme</p>
                        <p className="text-xs text-muted-foreground">They change everywhere when the theme changes.</p>
                        <div className="grid grid-cols-6 gap-1.5">
                            {([...Object.keys(theme.colors), "transparent"] as ColorToken[]).map((token) => (
                                <button key={token} type="button" title={COLOR_NAMES[token]} aria-label={COLOR_NAMES[token]} aria-pressed={value === token} onClick={() => onChange(token)} className={cn("flex size-8 items-center justify-center rounded-md border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", value === token ? "border-primary ring-1 ring-primary" : "border-transparent hover:border-border-strong")}><Swatch color={paint(token)} className="size-6" /></button>
                            ))}
                        </div>
                    </div>
                    <div className="space-y-1.5 border-t pt-2"><p className="text-xs font-medium">Another colour</p><HexBox label={`${label}, another colour`} value={paint(counting) ?? theme.colors.primary} onChange={onChange} /></div>
                    {value ? <Button type="button" size="xs" variant="ghost" onClick={() => onChange(undefined)}><RotateCcw />Back to the theme</Button> : null}
                </PopoverContent>
            </Popover>
        </Labelled>
    );
}

/** A part of a panel that folds. */
export function Group({ title, children, open: startsOpen = true, aside }: { title: string; children: ReactNode; open?: boolean; aside?: ReactNode }) {
    const [open, setOpen] = useState(startsOpen), id = useId();
    return (
        <section className="border-b last:border-b-0">
            <div className="flex items-center gap-1 pr-3">
                <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)} className="flex h-8 min-w-0 flex-1 items-center gap-1.5 px-3 text-left text-xs font-semibold hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                    <ChevronDown className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", !open && "-rotate-90")} aria-hidden /><span className="truncate">{title}</span>
                </button>
                {aside}
            </div>
            <div id={id} hidden={!open} className="space-y-3 px-3 pb-3 pt-1">{open ? children : null}</div>
        </section>
    );
}
/** A panel's own heading: what it is and its one action. */
export function PanelTop({ title, action, children }: { title: string; action?: ReactNode; children?: ReactNode }) {
    return (
        <div className="sticky top-0 z-10 space-y-2 border-b bg-card px-3 py-2">
            <div className="flex min-h-7 items-center justify-between gap-2"><h2 className="min-w-0 truncate text-sm font-semibold">{title}</h2>{action}</div>
            {children}
        </div>
    );
}
