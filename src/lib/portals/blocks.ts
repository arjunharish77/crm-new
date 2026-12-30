import { z } from "zod";
import { ID, nodeId } from "./forms";
import { ASSET_ID, nodeStyleSchema, type NodeStyle } from "./style";

// Every block a portal page can hold: its settings, what may go inside it, and on which pages it works. One list
// for the builder (its "add" menu and settings), the page itself, the check before publishing and AI apps (the kit).

const words = (max: number) => z.string().max(max);
const assetId = z.string().regex(ASSET_ID);
const icon = z.string().regex(/^[a-z0-9-]{1,40}$/);

/** Where a link goes: a page of this portal, a web address, email, phone, a part of this page, a file, a pop-up, or signing in and out. */
export const linkSchema = z.discriminatedUnion("to", [
  z.strictObject({ to: z.literal("page"), pageId: nodeId, anchor: z.string().regex(ID).optional() }),
  z.strictObject({ to: z.literal("url"), url: z.string().max(2000).regex(/^https?:\/\/[^\s"'<>\\]+$/i, "Use an address that starts with https://"), newTab: z.boolean().default(true) }),
  z.strictObject({ to: z.literal("email"), email: z.string().max(254).regex(/^[^\s@<>"'?&]+@[^\s@<>"'?&]+\.[^\s@<>"'?&]+$/) }),
  z.strictObject({ to: z.literal("phone"), phone: z.string().regex(/^\+?[\d ()-]{4,24}$/) }),
  z.strictObject({ to: z.literal("anchor"), anchor: z.string().regex(ID) }),
  z.strictObject({ to: z.literal("file"), assetId }),
  z.strictObject({ to: z.literal("popup"), nodeId }),
  z.strictObject({ to: z.literal("start"), formId: nodeId.optional() }),
  z.strictObject({ to: z.literal("signin") }), z.strictObject({ to: z.literal("signout") }),
]);
export type PortalLinkTarget = z.infer<typeof linkSchema>;

/** Simple formatted text: p, h2-h4, strong, em, u, s, a, ul, ol, li, br, blockquote. Cleaned on the server when saved. */
const richText = words(30000);
const item = <T extends z.ZodRawShape>(shape: T) => z.strictObject({ id: nodeId, ...shape });

export type BlockCategory = "Layout" | "Content" | "CRM" | "Signed in" | "Site";
export type BlockDefinition = {
  type: string; label: string; description: string; category: BlockCategory; icon: string;
  props: z.ZodObject;
  /** "any": other blocks; a list: only these; missing: nothing goes inside. */
  children?: "any" | string[];
  /** Only inside one of these. */
  parents?: string[];
  /** SIGNED_IN: shows a person's own data, only on pages for signed-in people. */
  access?: "SIGNED_IN";
  /** Only makes sense for these packs. */
  packs?: string[];
  make: () => { props: Record<string, unknown>; style?: NodeStyle; children?: BlockSeed[] };
};
export type BlockSeed = { type: string; props?: Record<string, unknown>; style?: NodeStyle; children?: BlockSeed[] };

const none = z.strictObject({});
const define = (definition: BlockDefinition) => definition;
const HEADING = z.enum(["1", "2", "3", "4", "5", "6"]);
const buttonProps = z.strictObject({ text: words(120), link: linkSchema.optional(), look: z.enum(["filled", "outline", "soft", "link"]).default("filled"), tone: z.enum(["primary", "accent", "neutral"]).default("primary"), icon: icon.optional(), iconAt: z.enum(["start", "end"]).default("start"), full: z.boolean().default(false) });

export const BLOCKS: BlockDefinition[] = [
  // ---- Layout
  define({ type: "section", label: "Section", description: "A full-width band of the page; its content keeps the portal's width.", category: "Layout", icon: "rectangle-horizontal", children: "any",
    props: z.strictObject({ name: words(80).optional(), anchor: z.string().regex(ID).optional(), width: z.enum(["content", "narrow", "wide", "full"]).default("content") }),
    make: () => ({ props: { width: "content" }, style: { base: { padding: { top: 64, bottom: 64 } }, phone: { padding: { top: 40, bottom: 40 } } } }) }),
  define({ type: "columns", label: "Columns", description: "Blocks side by side; under each other on a phone.", category: "Layout", icon: "columns-2", children: "any",
    props: z.strictObject({ stackOn: z.enum(["phone", "tablet", "never"]).default("phone") }),
    make: () => ({ props: { stackOn: "phone" }, style: { base: { columns: 2, gap: 32 } }, children: [{ type: "box" }, { type: "box" }] }) }),
  define({ type: "grid", label: "Grid", description: "Equal cells in rows, for cards.", category: "Layout", icon: "layout-grid", children: "any", props: none,
    make: () => ({ props: {}, style: { base: { columns: 3, gap: 24 }, tablet: { columns: 2 }, phone: { columns: 1 } }, children: [{ type: "box" }, { type: "box" }, { type: "box" }] }) }),
  define({ type: "row", label: "Row", description: "Blocks in one line, for buttons or logos.", category: "Layout", icon: "gallery-horizontal", children: "any", props: none,
    make: () => ({ props: {}, style: { base: { gap: 12, wrap: true, align: "center" } } }) }),
  define({ type: "box", label: "Box", description: "Holds blocks under each other; can be a card or a link.", category: "Layout", icon: "square", children: "any", props: z.strictObject({ link: linkSchema.optional() }),
    make: () => ({ props: {}, style: { base: { gap: 12 } } }) }),
  define({ type: "spacer", label: "Space", description: "Empty space.", category: "Layout", icon: "move-vertical", props: z.strictObject({ size: z.number().min(0).max(400) }), make: () => ({ props: { size: 32 } }) }),
  define({ type: "divider", label: "Line", description: "A thin line between parts.", category: "Layout", icon: "minus", props: none, make: () => ({ props: {} }) }),
  // ---- Content
  define({ type: "heading", label: "Heading", description: "A title.", category: "Content", icon: "heading", props: z.strictObject({ text: words(400), level: HEADING.default("2"), looksLike: HEADING.optional() }), make: () => ({ props: { text: "Your heading", level: "2" } }) }),
  define({ type: "text", label: "Text", description: "Paragraphs with bold, links and lists.", category: "Content", icon: "text", props: z.strictObject({ html: richText }), make: () => ({ props: { html: "<p>Write something about this.</p>" } }) }),
  define({ type: "image", label: "Picture", description: "One picture, with words for people who can't see it.", category: "Content", icon: "image", props: z.strictObject({ assetId: assetId.optional(), alt: words(300).default(""), decorative: z.boolean().default(false), link: linkSchema.optional(), caption: words(300).optional() }), make: () => ({ props: { alt: "", decorative: false }, style: { base: { width: "full" } } }) }),
  define({ type: "video", label: "Video", description: "A YouTube or Vimeo video; it loads when it is pressed.", category: "Content", icon: "play", props: z.strictObject({ url: z.string().max(300).regex(/^https:\/\/(?:www\.youtube\.com\/watch\?v=|youtu\.be\/|vimeo\.com\/|player\.vimeo\.com\/video\/|www\.youtube\.com\/embed\/)[A-Za-z0-9_-]+[^\s"'<>]*$/, "Use a YouTube or Vimeo address").optional(), title: words(200).default("Video"), posterId: assetId.optional() }), make: () => ({ props: { title: "Video" } }) }),
  define({ type: "button", label: "Button", description: "Goes to a page, an address, a form or a pop-up.", category: "Content", icon: "mouse-pointer-click", props: buttonProps, make: () => ({ props: { text: "Apply now", look: "filled", tone: "primary", link: { to: "start" } } }) }),
  define({ type: "icon", label: "Icon", description: "A small line icon.", category: "Content", icon: "star", props: z.strictObject({ name: icon, size: z.number().min(12).max(160).default(32), label: words(120).optional() }), make: () => ({ props: { name: "graduation-cap", size: 32 } }) }),
  define({ type: "list", label: "List", description: "Points with an icon or numbers.", category: "Content", icon: "list-checks", props: z.strictObject({ look: z.enum(["check", "dot", "number", "arrow"]).default("check"), items: z.array(item({ text: words(600) })).max(60) }), make: () => ({ props: { look: "check", items: [{ id: "a", text: "First point" }, { id: "b", text: "Second point" }] } }) }),
  define({ type: "table", label: "Table", description: "Rows and columns; scrolls sideways on a phone.", category: "Content", icon: "table", props: z.strictObject({ caption: words(200).optional(), header: z.boolean().default(true), rows: z.array(z.strictObject({ id: nodeId, cells: z.array(words(600)).min(1).max(12) })).min(1).max(100) }), make: () => ({ props: { header: true, rows: [{ id: "a", cells: ["", "First", "Second"] }, { id: "b", cells: ["Row", "", ""] }] } }) }),
  define({ type: "tabs", label: "Tabs", description: "Parts behind tabs.", category: "Content", icon: "panel-top", children: ["panel"], props: none, make: () => ({ props: {}, children: [{ type: "panel", props: { title: "First" } }, { type: "panel", props: { title: "Second" } }] }) }),
  define({ type: "accordion", label: "Questions and answers", description: "Parts that open one by one.", category: "Content", icon: "list-collapse", children: ["panel"], props: z.strictObject({ firstOpen: z.boolean().default(false) }), make: () => ({ props: { firstOpen: false }, children: [{ type: "panel", props: { title: "First question" }, children: [{ type: "text" }] }, { type: "panel", props: { title: "Second question" }, children: [{ type: "text" }] }] }) }),
  define({ type: "slider", label: "Slider", description: "Parts that slide sideways.", category: "Content", icon: "gallery-horizontal-end", children: ["panel"], props: z.strictObject({ perView: z.number().int().min(1).max(4).default(1), auto: z.number().int().min(0).max(30).default(0) }), make: () => ({ props: { perView: 1, auto: 0 }, children: [{ type: "panel", props: { title: "Slide 1" } }, { type: "panel", props: { title: "Slide 2" } }] }) }),
  define({ type: "panel", label: "Part", description: "One tab, question or slide.", category: "Content", icon: "square", children: "any", parents: ["tabs", "accordion", "slider"], props: z.strictObject({ title: words(200) }), make: () => ({ props: { title: "New part" } }) }),
  define({ type: "gallery", label: "Gallery", description: "Pictures in a grid that open large.", category: "Content", icon: "images", props: z.strictObject({ columns: z.number().int().min(1).max(6).default(3), items: z.array(item({ assetId, alt: words(300).default(""), caption: words(300).optional() })).max(60) }), make: () => ({ props: { columns: 3, items: [] } }) }),
  define({ type: "popup", label: "Pop-up", description: "Opens over the page from a button.", category: "Content", icon: "app-window", children: "any", props: z.strictObject({ title: words(200), size: z.enum(["small", "medium", "large"]).default("medium") }), make: () => ({ props: { title: "Pop-up", size: "medium" }, children: [{ type: "text" }] }) }),
  define({ type: "countdown", label: "Countdown", description: "Time left until a day.", category: "Content", icon: "timer", props: z.strictObject({ until: z.iso.datetime({ offset: true }).optional(), done: words(200).default("Closed") }), make: () => ({ props: { done: "Closed" } }) }),
  define({ type: "testimonials", label: "Testimonials", description: "What people say, with name and picture.", category: "Content", icon: "quote", props: z.strictObject({ columns: z.number().int().min(1).max(4).default(2), items: z.array(item({ quote: words(1000), name: words(120), role: words(160).optional(), assetId: assetId.optional() })).max(30) }), make: () => ({ props: { columns: 2, items: [{ id: "a", quote: "What they said.", name: "Name" }] } }) }),
  define({ type: "stats", label: "Numbers", description: "Large numbers with a line under each.", category: "Content", icon: "hash", props: z.strictObject({ items: z.array(item({ value: words(40), label: words(160) })).min(1).max(12) }), make: () => ({ props: { items: [{ id: "a", value: "100", label: "What it counts" }, { id: "b", value: "24", label: "What it counts" }] } }) }),
  define({ type: "map", label: "Map", description: "A place, as a link that opens the map.", category: "Content", icon: "map-pin", props: z.strictObject({ place: words(300), address: words(500).optional(), assetId: assetId.optional() }), make: () => ({ props: { place: "Our address" } }) }),
  define({ type: "html", label: "HTML", description: "Own HTML. Scripts, forms and frames are removed.", category: "Content", icon: "code", props: z.strictObject({ html: words(60000) }), make: () => ({ props: { html: "<p>Your HTML</p>" } }) }),
  // ---- CRM
  define({ type: "programmeList", label: "Programme list", description: "The programmes of the catalogue, with search and filters.", category: "CRM", icon: "library", packs: ["education"], props: z.strictObject({ search: z.boolean().default(true), filters: z.array(z.enum(["university", "level", "intake"])).max(3).default(["level"]), programIds: z.array(z.string().max(64)).max(200).optional(), columns: z.number().int().min(1).max(4).default(3), applyText: words(60).default("Apply"), detailPageId: nodeId.optional() }), make: () => ({ props: { search: true, filters: ["level"], columns: 3, applyText: "Apply" } }) }),
  define({ type: "programmeDetails", label: "Programme details", description: "One programme from the catalogue; on a programme page it follows the address.", category: "CRM", icon: "book-open", packs: ["education"], props: z.strictObject({ programId: z.string().max(64).optional(), show: z.array(z.enum(["description", "facts", "courses", "intakes", "documents", "fees"])).max(6).default(["description", "facts", "intakes", "documents"]), applyText: words(60).default("Apply") }), make: () => ({ props: { show: ["description", "facts", "intakes", "documents"], applyText: "Apply" } }) }),
  define({ type: "eligibilityCheck", label: "Eligibility check", description: "Asks what a programme needs and says whether it fits.", category: "CRM", icon: "badge-check", packs: ["education"], props: z.strictObject({ programId: z.string().max(64).optional(), title: words(200).default("Can I apply?") }), make: () => ({ props: { title: "Can I apply?" } }) }),
  define({ type: "feeTable", label: "Fee table", description: "The fees of this portal, always the current amounts.", category: "CRM", icon: "indian-rupee", props: z.strictObject({ programId: z.string().max(64).optional(), title: words(200).optional() }), make: () => ({ props: {} }) }),
  define({ type: "enquiryForm", label: "Enquiry form", description: "Anyone can fill it in; it makes a lead.", category: "CRM", icon: "clipboard-pen", props: z.strictObject({ formId: nodeId.optional() }), make: () => ({ props: {} }) }),
  define({ type: "startForm", label: "Start button with choice", description: "Starts the application or request, with a choice of programme where there is one.", category: "CRM", icon: "file-plus", props: z.strictObject({ formId: nodeId.optional(), text: words(120).default("Start your application"), programId: z.string().max(64).optional() }), make: () => ({ props: { text: "Start your application" } }) }),
  // ---- Signed in
  define({ type: "signIn", label: "Sign in", description: "Asks for an email or phone and a code.", category: "Site", icon: "log-in", props: z.strictObject({ title: words(200).default("Sign in or register"), text: words(1000).optional() }), make: () => ({ props: { title: "Sign in or register", text: "We send you a code. There is no password to remember." } }) }),
  define({ type: "mySubmissions", label: "What they sent in", description: "What the person started and sent in.", category: "Signed in", icon: "files", access: "SIGNED_IN", props: z.strictObject({ title: words(200).optional(), emptyText: words(400).default("You haven't started anything yet."), startText: words(80).default("Start") }), make: () => ({ props: { emptyText: "You haven't started anything yet.", startText: "Start" } }) }),
  define({ type: "journey", label: "Everything to do", description: "The form, the documents and the payment on one page, each with its own progress, and one button to send it in.", category: "Signed in", icon: "list-todo", access: "SIGNED_IN", props: z.strictObject({ title: words(200).optional(), text: words(1000).optional() }), make: () => ({ props: {} }) }),
  define({ type: "submissionForm", label: "Application form", description: "The form itself, step by step, saved while it is filled in.", category: "Signed in", icon: "clipboard-list", access: "SIGNED_IN", props: z.strictObject({ steps: z.enum(["side", "top"]).default("side") }), make: () => ({ props: { steps: "side" } }) }),
  define({ type: "submissionStatus", label: "Status", description: "Where it stands and what is still needed.", category: "Signed in", icon: "milestone", access: "SIGNED_IN", props: z.strictObject({ title: words(200).optional(), showTimeline: z.boolean().default(true) }), make: () => ({ props: { showTimeline: true } }) }),
  define({ type: "documents", label: "Documents", description: "What to upload, what was accepted and what has to be sent again.", category: "Signed in", icon: "folder-up", access: "SIGNED_IN", props: z.strictObject({ title: words(200).optional() }), make: () => ({ props: {} }) }),
  define({ type: "payments", label: "Payments", description: "Fees to pay, payments made and receipts.", category: "Signed in", icon: "wallet", access: "SIGNED_IN", props: z.strictObject({ title: words(200).optional() }), make: () => ({ props: {} }) }),
  define({ type: "interview", label: "Interview", description: "Chooses a time for an online interview, and shows the one that is booked.", category: "Signed in", icon: "calendar-clock", access: "SIGNED_IN", props: z.strictObject({ title: words(200).optional() }), make: () => ({ props: {} }) }),
  define({ type: "messages", label: "Questions", description: "Asks the team something and shows the answers.", category: "Signed in", icon: "messages-square", access: "SIGNED_IN", props: z.strictObject({ title: words(200).optional(), placeholder: words(200).default("Write your question") }), make: () => ({ props: { placeholder: "Write your question" } }) }),
  define({ type: "profile", label: "Profile", description: "Name, email, phone and language.", category: "Signed in", icon: "circle-user", access: "SIGNED_IN", props: z.strictObject({ title: words(200).optional() }), make: () => ({ props: {} }) }),
  // ---- Site
  define({ type: "logo", label: "Logo", description: "The portal's logo; goes to the first page.", category: "Site", icon: "badge", props: z.strictObject({ assetId: assetId.optional(), text: words(120).optional(), height: z.number().min(16).max(200).default(40) }), make: () => ({ props: { height: 40 } }) }),
  define({ type: "menu", label: "Menu", description: "The pages of a menu; folds up on a phone.", category: "Site", icon: "menu", props: z.strictObject({ menu: z.enum(["header", "footer", "account"]).default("header"), look: z.enum(["row", "column"]).default("row") }), make: () => ({ props: { menu: "header", look: "row" } }) }),
  define({ type: "accountButton", label: "Account button", description: "Sign in, or the person's own menu once signed in.", category: "Site", icon: "user", props: z.strictObject({ text: words(60).default("Sign in") }), make: () => ({ props: { text: "Sign in" } }) }),
  define({ type: "languageSwitch", label: "Language switch", description: "Shown when the portal has more than one language.", category: "Site", icon: "languages", props: none, make: () => ({ props: {} }) }),
  define({ type: "socialLinks", label: "Social links", description: "Icons that go to your pages.", category: "Site", icon: "share-2", props: z.strictObject({ items: z.array(item({ network: z.enum(["facebook", "instagram", "youtube", "linkedin", "x", "whatsapp", "website"]), url: z.string().max(500).regex(/^https:\/\/[^\s"'<>\\]+$/i) })).max(12) }), make: () => ({ props: { items: [] } }) }),
  define({ type: "part", label: "Shared part", description: "A part that is used in several places; change it once.", category: "Site", icon: "component", props: z.strictObject({ partId: nodeId }), make: () => ({ props: { partId: "" } }) }),
];

const byType = new Map(BLOCKS.map((block) => [block.type, block]));
export const blockDefinition = (type: string) => byType.get(type);
export const BLOCK_TYPES = BLOCKS.map((block) => block.type);

export type PortalNode = { id: string; type: string; name?: string; props: Record<string, unknown>; style?: NodeStyle; children?: PortalNode[] };

export const nodeSchema: z.ZodType<PortalNode> = z.lazy(() => z.strictObject({
  id: nodeId, type: z.enum(BLOCK_TYPES as [string, ...string[]]), name: z.string().max(80).optional(), props: z.record(z.string(), z.unknown()).default({}), style: nodeStyleSchema.optional(), children: z.array(nodeSchema).max(200).optional(),
}).superRefine((node, context) => {
  const definition = byType.get(node.type)!;
  const checked = definition.props.safeParse(node.props);
  if (!checked.success) for (const issue of checked.error.issues) context.addIssue({ code: "custom", path: ["props", ...issue.path], message: `${definition.label}: ${issue.message}` });
  if (node.children?.length && !definition.children) context.addIssue({ code: "custom", path: ["children"], message: `Nothing can go inside "${definition.label}"` });
  node.children?.forEach((child, at) => {
    if (Array.isArray(definition.children) && !definition.children.includes(child.type)) context.addIssue({ code: "custom", path: ["children", at], message: `"${definition.label}" can only hold: ${definition.children.join(", ")}` });
    const parents = byType.get(child.type)?.parents;
    if (parents && !parents.includes(node.type)) context.addIssue({ code: "custom", path: ["children", at], message: `"${byType.get(child.type)!.label}" can't go inside "${definition.label}"` });
  });
}));

/** The props with their defaults filled in. */
export function blockProps<T = Record<string, any>>(node: PortalNode): T {
  const checked = byType.get(node.type)?.props.safeParse(node.props);
  return (checked?.success ? checked.data : node.props) as T;
}

export const newId = (): string => `n${Array.from(globalThis.crypto.getRandomValues(new Uint8Array(6)), (part) => part.toString(36).padStart(2, "0")).join("").slice(0, 10)}`;

/** A new block with its starting settings, and what starts inside it. */
export function makeNode(seed: string | BlockSeed): PortalNode {
  const wanted: BlockSeed = typeof seed === "string" ? { type: seed } : seed;
  const definition = byType.get(wanted.type);
  if (!definition) throw new Error(`UNKNOWN_BLOCK:${wanted.type}`);
  const start = definition.make();
  const children = wanted.children ?? start.children;
  const style = wanted.style ?? start.style;
  return { id: newId(), type: wanted.type, props: { ...start.props, ...wanted.props }, ...(style ? { style } : {}), ...(definition.children ? { children: (children ?? []).map(makeNode) } : {}) };
}
