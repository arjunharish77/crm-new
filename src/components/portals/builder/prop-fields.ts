import type { z } from "zod";
import { blockDefinition } from "@/lib/portals/blocks";

// The settings panel of a block, made from the block's own list of settings (blocks.ts): which control fits each one,
// what it is called and what it takes. A new setting there shows up here by itself, with a plain name if it has none.

export type Choice = { value: string; label: string };
type Common = { key: string; label: string; help?: string; optional: boolean; /** For the check while typing. */ schema: z.ZodType };
export type PropField = Common & (
    | { kind: "text"; max?: number; long: boolean }
    | { kind: "rich" } | { kind: "code"; max?: number } | { kind: "link" } | { kind: "asset"; alt?: string }
    | { kind: "icon" } | { kind: "datetime" } | { kind: "switch" }
    | { kind: "number"; min?: number; max?: number; whole: boolean }
    | { kind: "choice"; choices: Choice[] } | { kind: "several"; choices: Choice[] }
    | { kind: "form"; purpose: "ENQUIRY" | "SUBMISSION" } | { kind: "programme" } | { kind: "programmes" } | { kind: "page" } | { kind: "part" }
    | { kind: "items"; fields: PropField[]; min: number; max: number; one: string } | { kind: "table" }
);

const LABELS: Record<string, string> = {
    text: "Words", html: "Words", title: "Title", level: "Level", looksLike: "Looks like level", link: "Goes to", look: "Look", tone: "Colour", icon: "Icon", iconAt: "Icon place", full: "As wide as its place",
    name: "Name", anchor: "Name for links", width: "Width", stackOn: "Under each other on", size: "Size", alt: "Words for people who can't see it", decorative: "Only decoration", caption: "Line under it",
    assetId: "Picture", posterId: "Picture before it plays", url: "Address", label: "Line under it", items: "Entries", header: "First row is a heading", rows: "Cells", firstOpen: "First one starts open",
    perView: "How many side by side", auto: "Moves by itself after (seconds, 0 is never)", columns: "Columns", until: "Until", done: "When the day has come", quote: "What they said", role: "Who they are", value: "Number",
    place: "Place", address: "Address", search: "With a search box", filters: "Filters", programIds: "Only these programmes", applyText: "Words on the button", detailPageId: "Page of one programme",
    programId: "Programme", show: "Shows", formId: "Form", emptyText: "When there is nothing yet", startText: "Words on the start button", steps: "Steps", showTimeline: "Show what happened before", placeholder: "Grey words in the empty box",
    height: "Height (px)", menu: "Which menu", network: "Where", partId: "Shared part",
};
const OWN_LABELS: Record<string, string> = {
    "section.name": "Name in the builder", "icon.name": "Icon", "icon.label": "What it means, for people who can't see it", "icon.size": "Size (px)", "spacer.size": "Height (px)", "testimonials.items.assetId": "Picture of the person",
    "testimonials.items.name": "Their name", "image.link": "Goes to when pressed", "box.link": "Goes to when pressed", "map.assetId": "Picture of the map", "logo.assetId": "Another logo than the portal's", "logo.text": "Name beside the logo",
    "list.items.text": "Point", "html.html": "HTML", "table.caption": "Title of the table", "accountButton.text": "Words when signed out", "signIn.text": "Words under the title", "journey.text": "Words under the title", "mySubmissions.title": "Title", "gallery.items.caption": "Line under it",
    "video.title": "What the video shows", "popup.size": "Size", "stats.items.value": "Number", "stats.items.label": "What it counts", "submissionForm.steps": "Steps are shown", "socialLinks.items.url": "Address of your page",
};
const HELP: Record<string, string> = {
    "section.anchor": "A link can jump to this part, such as fees", "heading.level": "1 is the page's title; use it once", "heading.looksLike": "Keeps the level but changes the size", "image.alt": "Turn the switch below on instead when the picture says nothing new",
    "video.url": "A YouTube or Vimeo address", "programmeList.programIds": "Empty shows every open programme", "programmeDetails.programId": "Empty follows the page's address", "programmeList.detailPageId": "Where a programme's name goes",
    "map.address": "The map opens at this address", "eligibilityCheck.programId": "Empty lets the visitor choose", "feeTable.programId": "Empty shows the fees of everything", "startForm.programId": "Empty lets the visitor choose",
};
const CHOICES: Record<string, string> = {
    content: "Page width", narrow: "Narrow", wide: "Wide", full: "Whole screen", phone: "Phones", tablet: "Tablets and phones", never: "Never", filled: "Filled", outline: "Outline", soft: "Soft", link: "Only words",
    primary: "Main colour", accent: "Second colour", neutral: "Grey", start: "Before the words", end: "After the words", check: "Ticks", dot: "Dots", number: "Numbers", arrow: "Arrows", small: "Small", medium: "Medium", large: "Large",
    university: "University", level: "Level", intake: "Intake", description: "Description", facts: "Facts", courses: "Courses", intakes: "Intakes", documents: "Documents", fees: "Fees", side: "On the left", top: "On top",
    header: "Top menu", footer: "Bottom menu", account: "Menu of signed-in people", row: "Side by side", column: "Under each other", facebook: "Facebook", instagram: "Instagram", youtube: "YouTube", linkedin: "LinkedIn", x: "X", whatsapp: "WhatsApp", website: "Website",
};
const ENTRY: Record<string, string> = { list: "point", gallery: "picture", testimonials: "person", stats: "number", socialLinks: "link" };

type Peeled = { schema: any; optional: boolean };
/** The setting itself, without "optional" and "starts as". */
export function peel(schema: z.ZodType): Peeled {
    let inner: any = schema, optional = false;
    for (;;) {
        const type = inner?.def?.type;
        if (type === "optional" || type === "nullable") optional = true; else if (type !== "default" && type !== "prefault") return { schema: inner, optional };
        inner = inner.def.innerType;
    }
}
const inWords = (key: string) => { const words = key.replace(/([A-Z])/g, " $1").toLowerCase(); return words.charAt(0).toUpperCase() + words.slice(1); };
const limit = (schema: any, which: "minimum" | "maximum"): number | undefined => schema.def.checks?.map((check: any) => check._zod?.def?.[which]).find((value: unknown) => typeof value === "number");

function choicesOf(schema: any, path: string): Choice[] {
    return (schema.options as string[]).map((value) => ({ value, label: path === "heading.level" || path === "heading.looksLike" ? `Level ${value}` : CHOICES[value] ?? inWords(value) }));
}
function fieldOf(type: string, path: string, key: string, raw: z.ZodType): PropField | null {
    const { schema, optional } = peel(raw), own = `${type}.${path}`;
    const common: Common = { key, label: OWN_LABELS[own] ?? LABELS[key] ?? inWords(key), optional, schema: raw, ...(HELP[own] ? { help: HELP[own] } : {}) };
    if (key === "id") return null;
    if (key === "link") return { ...common, kind: "link" };
    if (key === "assetId" || key === "posterId") return { ...common, kind: "asset" };
    if (key === "html") return type === "html" ? { ...common, kind: "code", max: schema.maxLength ?? undefined } : { ...common, kind: "rich" };
    if (key === "icon" || own === "icon.name") return { ...common, kind: "icon" };
    if (key === "formId") return { ...common, kind: "form", purpose: type === "enquiryForm" ? "ENQUIRY" : "SUBMISSION" };
    if (key === "programId") return { ...common, kind: "programme" };
    if (key === "programIds") return { ...common, kind: "programmes" };
    if (key === "detailPageId") return { ...common, kind: "page" };
    if (key === "partId") return { ...common, kind: "part" };
    if (key === "rows") return { ...common, kind: "table" };
    switch (schema.def.type) {
        case "string": return schema.def.format === "datetime" ? { ...common, kind: "datetime" } : { ...common, kind: "text", max: schema.maxLength ?? undefined, long: (schema.maxLength ?? 0) >= 400 && key !== "url" };
        case "number": return { ...common, kind: "number", min: finite(schema.minValue), max: finite(schema.maxValue), whole: !!schema.def.checks?.some((check: any) => check._zod?.def?.check === "number_format") };
        case "boolean": return { ...common, kind: "switch" };
        case "enum": return { ...common, kind: "choice", choices: choicesOf(schema, own) };
        case "array": {
            const { schema: element } = peel(schema.element);
            if (element.def.type === "enum") return { ...common, kind: "several", choices: choicesOf(element, own) };
            if (element.def.type === "object") return { ...common, kind: "items", fields: shapeFields(type, element.shape, `${path}.`), min: limit(schema, "minimum") ?? 0, max: limit(schema, "maximum") ?? 100, one: ENTRY[type] ?? "entry" };
            return null;
        }
        default: return null;
    }
}
const finite = (value: unknown) => typeof value === "number" && Number.isFinite(value) && Math.abs(value) < Number.MAX_SAFE_INTEGER ? value : undefined;
const shapeFields = (type: string, shape: Record<string, z.ZodType>, before = ""): PropField[] => Object.entries(shape).flatMap(([key, schema]) => fieldOf(type, `${before}${key}`, key, schema) ?? []);

const known = new Map<string, PropField[]>();
export function propFields(type: string): PropField[] {
    let fields = known.get(type);
    if (!fields) { fields = shapeFields(type, (blockDefinition(type)?.props.shape ?? {}) as Record<string, z.ZodType>); known.set(type, fields); }
    return fields;
}

/** Whether a typed value can be kept; what is wrong with it otherwise. */
export function checkProp(field: Pick<PropField, "schema">, value: unknown): string | null {
    const checked = field.schema.safeParse(value);
    return checked.success ? null : checked.error.issues[0]?.message ?? "This can't be used";
}
/** What a new entry of a list starts with; null when something has to be chosen first (a picture). */
export function newEntry(fields: PropField[], id: string): Record<string, unknown> | null {
    const entry: Record<string, unknown> = { id };
    for (const field of fields) {
        if (field.optional) continue;
        if (field.kind === "asset") return null;
        if (field.kind === "text") entry[field.key] = field.key === "url" ? "https://example.com" : field.key === "alt" ? "" : `New ${field.label.toLowerCase()}`.slice(0, field.max ?? 200);
        else if (field.kind === "choice") entry[field.key] = field.choices[0].value;
        else if (field.kind === "number") entry[field.key] = field.min ?? 0;
        else if (field.kind === "switch") entry[field.key] = false;
    }
    return entry;
}
