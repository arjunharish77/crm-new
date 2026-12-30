import { z } from "zod";
import { BLOCKS, linkSchema, type BlockCategory, type BlockDefinition } from "./blocks";
import { MAX_DEPTH, MAX_DOCUMENT_BYTES, MAX_NODES, menuItemSchema, PAGE_KINDS, pageSchema, RESERVED_PATHS } from "./document";
import { CHOICE_TYPES, conditionSchema, fieldSchema, FIELD_TYPES, formSchema, ID, ruleSchema, simpleFieldSchema, stepSchema } from "./forms";
import { packOf } from "./packs";
import { STARTER_LOOKS } from "./starters";
import { ASSET_ID, COLOR_TOKENS, colorValue, HEX, nodeStyleSchema, styleValuesSchema, SYSTEM_FONTS, themeSchema } from "./style";
import { LANGUAGE_NAMES } from "./text";

// The building kit: everything an AI app needs to know to build a portal, written out of the same definitions the
// builder and the server's check use, so it can't say something else than they do. Pure. In parts: together they
// would be more than an AI app reads in one answer.

// ---- A zod definition in short words -------------------------------------------------------------------------
export type JsonSchema = {
  title?: string; type?: string; const?: unknown; enum?: unknown[]; anyOf?: JsonSchema[]; oneOf?: JsonSchema[]; items?: JsonSchema; properties?: Record<string, JsonSchema>; required?: string[];
  additionalProperties?: boolean | JsonSchema; propertyNames?: JsonSchema; maxLength?: number; minLength?: number; minimum?: number; maximum?: number; minItems?: number; maxItems?: number; pattern?: string; format?: string; default?: unknown;
};
const PATTERN_WORDS = new Map<string, string>([
  [ID.source, "id"], [ASSET_ID.source, "file id"], [HEX.source, "colour such as #1f6feb"], ["^[a-z0-9-]{1,40}$", "icon name"],
  ["^https:\\/\\/[^\\s\"'<>\\\\]+$", "address that starts with https://"], ["^https?:\\/\\/[^\\s\"'<>\\\\]+$", "address that starts with https://"],
  ["^(?:100|[1-9]?\\d)(?:\\.\\d{1,2})?%$", "percentage such as \"50%\""], ["^\\+?[\\d ()-]{4,24}$", "phone number"], ["^[a-z][a-zA-Z0-9_]{0,59}$", "key: a small letter, then letters, numbers or _"],
]);
/** Definitions that have a part of the kit of their own are named, not written out again. */
const NAMED: Array<[z.ZodType, string]> = [[linkSchema, "link"], [colorValue, "colour"], [nodeStyleSchema, "style"], [conditionSchema, "condition"], [simpleFieldSchema, "question"], [fieldSchema, "question"], [stepSchema, "step"]];
const made = new WeakMap<z.ZodType, JsonSchema>();
export function jsonSchemaOf(schema: z.ZodType): JsonSchema {
  let json = made.get(schema);
  if (!json) {
    json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any", override: ({ zodSchema, jsonSchema }) => {
      const name = NAMED.find(([entry]) => entry === (zodSchema as unknown) && entry !== schema)?.[1];
      if (!name) return;
      for (const key of Object.keys(jsonSchema)) delete (jsonSchema as Record<string, unknown>)[key];
      jsonSchema.title = name;
    } }) as JsonSchema;
    made.set(schema, json);
  }
  return json;
}
const real = (value: number | undefined) => value !== undefined && Math.abs(value) < 1e12;
export function takes(schema: JsonSchema | undefined, depth = 0): string {
  if (!schema) return "anything";
  if (schema.title) return schema.title;
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  // With a word between figures: "1/1 | 4/3 | 3/2" would be taken for a phone number and hidden on its way out.
  if (schema.enum) return schema.enum.map((value) => JSON.stringify(value)).join(schema.enum.some((value) => /\d/.test(String(value))) ? " or " : " | ");
  const several = schema.anyOf ?? schema.oneOf;
  if (several) return [...new Set(several.map((entry) => takes(entry, depth)))].join(" or ");
  if (schema.type === "boolean") return "true or false";
  if (schema.type === "number" || schema.type === "integer") {
    const kind = schema.type === "integer" ? "whole number" : "number", low = real(schema.minimum), high = real(schema.maximum);
    return low && high ? `${kind} from ${schema.minimum} to ${schema.maximum}` : low ? `${kind} from ${schema.minimum}` : high ? `${kind} up to ${schema.maximum}` : kind;
  }
  if (schema.type === "array") return `list${schema.minItems || schema.maxItems ? ` (${schema.minItems ? `${schema.minItems} to ` : "up to "}${schema.maxItems ?? "any"})` : ""} of ${takes(schema.items, depth + 1)}`;
  if (schema.type === "object") {
    if (!schema.properties) return "{ key: value }";
    if (depth > 3) return "{ … }";
    return `{ ${settingsOf(schema).map((setting) => `${setting.name}${setting.needed ? "" : "?"}: ${setting.takes}`).join(", ")} }`;
  }
  if (schema.type === "string") {
    const known = schema.pattern && PATTERN_WORDS.get(schema.pattern);
    if (known) return known;
    if (schema.format === "date-time") return "moment with a time zone, such as 2027-06-30T18:00:00+05:30";
    return schema.maxLength ? `text up to ${schema.maxLength}` : "text";
  }
  return "anything";
}
/** Patterns that read worse than a word about them. */
const OWN_WORDS: Record<string, string> = { url: "address of a YouTube or Vimeo video", mapTo: "one of the names under mapTo", path: "small letters, numbers and -, with / between parts, such as about-us; empty for the first page", email: "email address" };
export type Setting = { name: string; needed: boolean; takes: string; starts?: unknown };
export function settingsOf(schema: JsonSchema): Setting[] {
  return Object.entries(schema.properties ?? {}).map(([name, entry]) => ({ name, needed: !!schema.required?.includes(name) && name !== "id", takes: OWN_WORDS[name] && entry.type === "string" && entry.pattern && !PATTERN_WORDS.has(entry.pattern) ? OWN_WORDS[name] : takes(entry, 1), ...(entry.default !== undefined ? { starts: entry.default } : {}) }));
}
const line = ({ name, needed, takes: accepted, starts }: Setting) => name === "id" ? "id: letters, numbers, - and _; made for you when left out" : `${name}${needed ? " (needed)" : ""}: ${accepted}${starts !== undefined && JSON.stringify(starts).length < 60 ? `; ${JSON.stringify(starts)} when left out` : ""}`;
const linesOf = (schema: z.ZodType, without: readonly string[] = []) => settingsOf(jsonSchemaOf(schema)).filter((setting) => !without.includes(setting.name)).map(line);

/** What a definition takes at one place in it, for an error that says what would be right. */
export function schemaAt(schema: JsonSchema | undefined, path: readonly PropertyKey[]): JsonSchema | undefined {
  if (!schema || !path.length) return schema;
  const [first, ...rest] = path, named = schema.title && NAMED.find(([, name]) => name === schema.title)?.[0];
  if (named) return schemaAt(jsonSchemaOf(named), path);
  const several = schema.anyOf ?? schema.oneOf;
  if (several) { const found = several.map((entry) => schemaAt(entry, path)).filter((entry): entry is JsonSchema => !!entry); return found.length > 1 ? { anyOf: found } : found[0]; }
  if (typeof first === "number" || (schema.type === "array" && /^\d+$/.test(String(first)))) return schemaAt(schema.items, rest);
  return schemaAt(schema.properties?.[String(first)], rest);
}

/** The tags a text block and an HTML block keep; everything else is taken out when it is saved. */
export const TEXT_BLOCK_TAGS = ["p", "h2", "h3", "h4", "strong", "em", "u", "s", "a", "ul", "ol", "li", "br", "blockquote"];
export const HTML_BLOCK_TAGS = [...TEXT_BLOCK_TAGS, "h1", "h5", "h6", "div", "span", "section", "article", "figure", "figcaption", "img", "hr", "small", "sub", "sup", "mark", "table", "thead", "tbody", "tr", "th", "td", "dl", "dt", "dd"];
const NOTES: Record<string, string> = {
  text: `html keeps only these tags: ${TEXT_BLOCK_TAGS.join(", ")}. No style and no classes: the look goes in style.`,
  html: `html keeps ${HTML_BLOCK_TAGS.join(", ")}, with class and simple inline style. A picture is <img src="asset:<file id>" alt="…">. Scripts, forms, buttons, frames, svg and addresses of pictures elsewhere are taken out. Use it only for what no other block can do.`,
  popup: "It shows nothing until a button or link opens it with { to: \"popup\", nodeId: <its id> }.", panel: "What a visitor sees when this tab, question or slide is open goes inside.", part: "The menu, logo and account button usually stand in the shared part that is the header.",
  interview: "Put it on a SIGNED_IN page with param: \"submission\", such as the status page. It shows nothing until an interview can be booked. A journey block has it in its own card already.",
  journey: "Put it on a page of kind SIGNED_IN with param: \"submission\". The person can do the form, the documents and the payment there in any order, and book the interview when it is time for one. Cards that don't apply are left out by themselves. The page with the submissionForm is still needed: the form's card opens it.",
  image: "Use alt for what the picture shows, or decorative: true for one that says nothing.",
};

// ---- Blocks ----------------------------------------------------------------------------------------------------
/** What a block is given by the builder when it is added: a good first try for its settings and style. */
function exampleOf(definition: BlockDefinition) {
  const start = definition.make();
  return { type: definition.type, props: start.props, ...(start.style ? { style: start.style } : {}), ...(start.children?.length ? { children: start.children.map((child) => ({ type: child.type, props: { ...BLOCKS.find((entry) => entry.type === child.type)!.make().props, ...child.props } })) } : {}) };
}
export function blockKit(definition: BlockDefinition) {
  return {
    type: definition.type, name: definition.label, does: definition.description,
    settings: linesOf(definition.props),
    ...(definition.children ? { inside: definition.children === "any" ? "any block except a section" : definition.children } : {}),
    ...(definition.parents ? { onlyInside: definition.parents } : {}),
    ...(definition.type === "section" ? { place: "directly on a page, or as the whole of a shared part; never inside another block" } : {}),
    ...(definition.access === "SIGNED_IN" ? { pages: "only on a page of kind SIGNED_IN" } : {}),
    ...(definition.packs ? { portals: definition.packs } : {}),
    ...(NOTES[definition.type] ? { note: NOTES[definition.type] } : {}),
    example: exampleOf(definition),
  };
}

// ---- Changes edit_portal can make ----------------------------------------------------------------------------------
const id = z.string().regex(ID);
const at = z.number().int().min(0).max(4000);
const anything = z.unknown();
const list = z.array(z.unknown()).max(500);
/** Where blocks go: on a page or inside a block, or beside another block. */
const place = { pageId: id.optional(), insideId: id.optional(), beforeId: id.optional(), afterId: id.optional(), at: at.optional() };
const PLACE = "Where: pageId (straight on a page) or insideId (inside a block), with at (0 is first; left out: last); or beforeId or afterId (beside that block).";
const orNull = <T extends z.ZodType>(schema: T) => schema.nullable().optional();
export type EditDefinition = { does: string; more?: string; input: z.ZodObject; example?: Record<string, unknown> };
export const EDITS = {
  theme: { does: "Changes the look of the whole portal. Give only what changes; `look` starts from one of the ready looks first.", more: "The names are in the part theme.", input: z.strictObject({ look: z.string().max(40).optional(), set: anything.optional() }), example: { set: { colors: { primary: "#7a1f3d", onPrimary: "#ffffff" }, headingFont: "serif", buttons: { radius: 24 } } } },
  site: { does: "Name, search text, logo, browser icon, sharing picture and privacy page. null empties one.", input: z.strictObject({ title: z.string().optional(), description: orNull(z.string()), logoId: orNull(z.string()), faviconId: orNull(z.string()), shareImageId: orNull(z.string()), privacyPageId: orNull(z.string()), privacyUrl: orNull(z.string()) }), example: { title: "Example College admissions", privacyPageId: "privacy" } },
  css: { does: "The portal's own CSS, for what the settings can't do. Replaces it, or adds to it with add: true.", more: "A block is .pn-<its id>. Nothing can be loaded from other addresses, and position: fixed is taken out.", input: z.strictObject({ css: z.string().max(60000), add: z.boolean().default(false) }), example: { css: ".pn-hero h1{letter-spacing:-.02em}", add: true } },
  menus: { does: "Replaces a menu: header, footer or account (shown to signed-in people).", more: "See the part links for a menu item.", input: z.strictObject({ header: list.optional(), footer: list.optional(), account: list.optional() }), example: { header: [{ label: "Programmes", link: { to: "page", pageId: "programmes" } }] } },
  header_footer: { does: "Which shared part is the top and the bottom of every page. null: none.", input: z.strictObject({ headerPartId: id.nullable().optional(), footerPartId: id.nullable().optional() }), example: { headerPartId: "top" } },
  languages: { does: "The main language and the others.", input: z.strictObject({ main: z.string().optional(), others: z.array(z.string()).max(12).optional() }), example: { others: ["hi"] } },
  translations: { does: "Texts in another language. get_portal_content with what TRANSLATIONS gives the keys. An empty text takes one away.", input: z.strictObject({ language: z.string(), texts: z.array(z.strictObject({ key: z.string().max(200), text: z.string().max(30000) })).min(1).max(1000) }), example: { language: "hi", texts: [{ key: "hero-title.text", text: "ऑनलाइन आवेदन करें" }] } },
  add_page: { does: "Adds a page with everything on it.", more: "See pages in the part overview for its settings; sections is the list of blocks, best all of type section.", input: z.strictObject({ page: anything, at: at.optional() }), example: { page: { id: "about", title: "About us", path: "about", description: "Who we are.", sections: [{ id: "about-top", type: "section", props: {}, children: [{ type: "heading", props: { text: "About us", level: "1" } }] }] } } },
  change_page: { does: "Changes a page's settings. With sections, everything on it is replaced; { keep: \"<block id>\" } in that list leaves a block as it is.", input: z.strictObject({ pageId: id, set: anything }), example: { pageId: "about", set: { description: "Who we are and where to find us." } } },
  copy_page: { does: "Copies a page, with its translations.", input: z.strictObject({ pageId: id, title: z.string().optional(), path: z.string().optional() }), example: { pageId: "mba", title: "BBA", path: "bba" } },
  move_page: { does: "Changes the order of the pages.", input: z.strictObject({ pageId: id, at }), example: { pageId: "about", at: 1 } },
  remove_page: { does: "Removes a page.", input: z.strictObject({ pageId: id }), example: { pageId: "about" } },
  add_blocks: { does: "Adds one or more blocks.", more: PLACE, input: z.strictObject({ ...place, blocks: z.array(z.unknown()).min(1).max(200) }), example: { afterId: "hero", blocks: [{ type: "section", children: [{ type: "heading", props: { text: "Why us" } }] }] } },
  change_block: { does: "Changes some settings or the style of one block. Give only what changes; null takes a setting or a style away.", more: "To replace what is inside a block use replace_block.", input: z.strictObject({ blockId: id, name: orNull(z.string()), props: anything.optional(), style: anything.optional() }), example: { blockId: "hero-title", props: { text: "Apply online" }, style: { phone: { fontSize: 30 } } } },
  replace_block: { does: "Puts a whole block, with everything in it, in the place of another. { keep: \"<block id>\" } inside leaves that block as it was.", input: z.strictObject({ blockId: id, block: anything }), example: { blockId: "hero", block: { type: "section", children: [{ keep: "hero-title" }, { type: "text", props: { html: "<p>New text.</p>" } }] } } },
  move_block: { does: "Moves a block.", more: PLACE, input: z.strictObject({ blockId: id, ...place }), example: { blockId: "fees", afterId: "programmes" } },
  copy_block: { does: "Copies a block. Without a place it stands right after the first.", more: PLACE, input: z.strictObject({ blockId: id, ...place }), example: { blockId: "card" } },
  remove_block: { does: "Removes a block and what is in it.", input: z.strictObject({ blockId: id }), example: { blockId: "fees" } },
  add_part: { does: "Adds a shared part: one block, with what is in it, that can be shown in many places (the top and bottom of the portal are shared parts).", more: "Show it with a block of type part.", input: z.strictObject({ part: anything }), example: { part: { id: "top", name: "Header", node: { type: "section", children: [{ type: "row", children: [{ type: "logo" }, { type: "menu" }, { type: "accountButton" }] }] } } } },
  change_part: { does: "Renames a shared part, or replaces what it holds.", input: z.strictObject({ partId: id, name: z.string().optional(), node: anything.optional() }), example: { partId: "top", name: "Header" } },
  remove_part: { does: "Removes a shared part.", input: z.strictObject({ partId: id }), example: { partId: "old-banner" } },
  share_block: { does: "Makes a block a shared part and leaves it where it is.", input: z.strictObject({ blockId: id, name: z.string().trim().min(1).max(80) }), example: { blockId: "contact", name: "Contact band" } },
  unshare_block: { does: "Puts an own copy where a shared part is shown.", input: z.strictObject({ blockId: id }), example: { blockId: "band" } },
  add_form: { does: "Adds a form with its steps and questions.", more: "See the part forms.", input: z.strictObject({ form: anything }), example: { form: { id: "callback", name: "Call me back", purpose: "ENQUIRY", steps: [{ title: "Your details", fields: [{ key: "email", type: "email", label: "Email", required: true, mapTo: "lead.email" }] }] } } },
  change_form: { does: "Changes a form's own settings. With steps, all its questions are replaced.", input: z.strictObject({ formId: id, set: anything }), example: { formId: "callback", set: { submitLabel: "Send" } } },
  remove_form: { does: "Removes a form.", input: z.strictObject({ formId: id }), example: { formId: "callback" } },
  add_step: { does: "Adds a step to a form.", input: z.strictObject({ formId: id, step: anything, at: at.optional() }), example: { formId: "apply", step: { title: "Your studies", fields: [] } } },
  change_step: { does: "Changes a step. With fields, its questions are replaced.", input: z.strictObject({ formId: id, stepId: id, set: anything }), example: { formId: "apply", stepId: "studies", set: { title: "Education" } } },
  remove_step: { does: "Removes a step and its questions.", input: z.strictObject({ formId: id, stepId: id }), example: { formId: "apply", stepId: "studies" } },
  add_question: { does: "Adds a question to a step.", input: z.strictObject({ formId: id, stepId: id, question: anything, at: at.optional() }), example: { formId: "apply", stepId: "you", question: { key: "city", type: "text", label: "City", width: "half" } } },
  change_question: { does: "Changes a question. Give only what changes; null takes a setting away.", input: z.strictObject({ formId: id, key: z.string(), set: anything }), example: { formId: "apply", key: "city", set: { required: true } } },
  remove_question: { does: "Removes a question.", input: z.strictObject({ formId: id, key: z.string() }), example: { formId: "apply", key: "city" } },
} satisfies Record<string, EditDefinition>;
export type EditName = keyof typeof EDITS;
export const EDIT_NAMES = Object.keys(EDITS) as [EditName, ...EditName[]];

// ---- The parts of the kit --------------------------------------------------------------------------------------------
export const KIT_PARTS = {
  overview: "How a portal is put together, pages, limits: read this first", advice: "How to turn a design into blocks", edits: "Every change edit_portal can make", layout: "Blocks that hold others: section, columns, grid, row, box",
  content: "Headings, text, pictures, buttons, tabs, questions and answers, numbers", crm: "Programme list, enquiry form, fee table and start button", signed_in: "Blocks of the signed-in pages", site: "Logo, menu, sign in, language switch, shared part",
  style: "The style of a block", theme: "Colours, fonts and ready looks", forms: "Forms, question types, conditions and where answers go", links: "Links and menu items", icons: "Names of the icons", choices: "This workspace's programmes, intakes, stages and lead fields",
} as const;
export type KitPart = keyof typeof KIT_PARTS;
const CATEGORY: Partial<Record<KitPart, BlockCategory>> = { layout: "Layout", content: "Content", crm: "CRM", signed_in: "Signed in", site: "Site" };

export const ADVICE = [
  "Ask before you build when the design leaves it open: what the portal is for, which pages, who may apply, which questions and files, the languages, the privacy notice, the texts that must not change.",
  "Read the colours, fonts, corner radius and spacing from the design and set them once in the theme. Use colour names (primary, surface, muted) in styles, not the same hex codes again and again.",
  "Choose the nearest of the ready fonts. A person can add a brand's own font as a WOFF2 file to the portal's files; then use asset:<file id>.",
  "Every horizontal band of the design is a section. Inside: columns for parts side by side, grid for equal cards, row for buttons or logos in one line, box for a card or a column.",
  "Text over a picture: a section with style.base.backgroundImage, with overlay and overlayOpacity so that the words stay readable.",
  "Give important blocks an id that says what they are (hero, hero-title, fees). It is used in links, CSS and translations. Ids are letters, numbers, - and _, and each is used once in the whole portal.",
  "One heading of level 1 per page. looksLike gives another size without changing the level.",
  "Set phone styles for large titles and wide paddings. columns go under each other on a phone by themselves; a grid needs phone columns of its own.",
  "Use the CRM's own blocks for what the CRM knows: programmeList, programmeDetails, feeTable, enquiryForm. Don't type programmes or fees into a table: they would go out of date.",
  "The first page has the empty path. An application needs a page of kind SIGN_IN with a signIn block, and SIGNED_IN pages with mySubmissions, submissionForm and submissionStatus. A journey block on a page of its own shows the form, the documents and the payment together, and people land there after starting. A new portal has them already: restyle them instead of building them again.",
  "A campaign page is of kind LANDING: it has no menu. Put one enquiryForm or one clear button on it.",
  "Keep forms short: a step has about four to eight questions. Use showIf for what only some people are asked. Give name, email and phone their place in the CRM with mapTo.",
  "Pictures: add_portal_picture for one at a public address, or make_portal_upload_link for how the person adds their own files. Then list_portal_files gives their ids. Never invent a file id. Write alt words for every picture.",
  "Translate after the texts are final. Read them with get_portal_content (TRANSLATIONS, only the missing ones).",
  "The words that people agree to, prices, dates and names of partners come from the person or the CRM. Never make them up; leave a clear placeholder and tell the person.",
  "Work in steps: theme and site first, then header and footer, then page after page, then forms, then translations. Read the problems in every answer. At the end: check_portal, make_portal_preview_link, publish_portal to STAGING.",
];

/** One part of the kit. `choices` and `icons` hold more than this file knows; the server adds them. */
export function kitPart(part: KitPart, packKey: string): Record<string, unknown> {
  const category = CATEGORY[part];
  if (category) return { blocks: BLOCKS.filter((block) => block.category === category && (!block.packs || block.packs.includes(packKey))).map(blockKit), note: "A block is { id?, type, name?, props, style?, children? }. The settings go into props. A new block without style starts with the style of its example." };
  if (part === "advice") return { advice: ADVICE };
  if (part === "edits") return {
    how: "edit_portal takes a list of these, each { do, … }, in order. All of them are saved, or none. A later one can use the id of something an earlier one made.",
    edits: Object.entries(EDITS as Record<string, EditDefinition>).map(([name, edit]) => ({ do: name, does: edit.does, ...(edit.more ? { more: edit.more } : {}), ...(edit.example ? { example: { do: name, ...edit.example } } : {}) })),
  };
  if (part === "style") return {
    how: "style is { base, tablet, phone, hover, animation, dark }. base counts everywhere; tablet (up to 1023 px) and phone (up to 639 px) only say what is different there. Sizes are in px.",
    sizes: linesOf(styleValuesSchema), hover: settingsOf(schemaAt(jsonSchemaOf(nodeStyleSchema), ["hover"])!).map(line), animation: takes(schemaAt(jsonSchemaOf(nodeStyleSchema), ["animation"])), dark: "true turns the theme's colours round for this block and what is in it",
    colour: `one of ${COLOR_TOKENS.join(", ")}, or a colour such as #1f6feb`, example: { base: { padding: { top: 72, bottom: 72 }, background: "surface", radius: 16 }, phone: { padding: { top: 40, bottom: 40 } }, hover: { shadow: "large", lift: true } },
  };
  if (part === "theme") return {
    settings: settingsOf(jsonSchemaOf(themeSchema)).map((setting) => setting.name === "colors" ? `colors: { ${settingsOf(schemaAt(jsonSchemaOf(themeSchema), ["colors"])!).map((entry) => entry.name).join(", ")} }, each a colour such as #1f6feb` : setting.name === "headingFont" || setting.name === "bodyFont" ? `${setting.name}: a font below, or asset:<file id> of an uploaded font` : `${setting.name}: ${setting.takes}`),
    fonts: Object.entries(SYSTEM_FONTS).map(([key, font]) => ({ font: key, name: font.label, looksLike: font.stack })), looks: STARTER_LOOKS.map(({ key, label, description, theme }) => ({ look: key, name: label, description, primary: theme.colors.primary, headingFont: theme.headingFont })),
    scale: "scale is how much bigger each heading level is than the one below; spacing is one step of the space between things.",
  };
  if (part === "links") return {
    links: (jsonSchemaOf(linkSchema).oneOf ?? jsonSchemaOf(linkSchema).anyOf ?? []).map((entry) => takes(entry, 1)),
    meaning: ["page: a page of this portal, and a part of it with anchor (the anchor of a section)", "anchor: a part of the same page", "file: a PDF among the portal's files", "popup: nodeId is the id of a popup block on the page", "start: starts the application or request", "signin, signout: signing in and out"],
    menuItem: linesOf(menuItemSchema), menus: "header shows in a menu block of the top, footer in one of the bottom, account behind the account button.",
    inText: "Links in the html of a text block are <a href=\"https://…\">, <a href=\"/about\"> for a page's path, or <a href=\"#fees\"> for an anchor.",
  };
  if (part === "forms") {
    const pack = packOf(packKey);
    return {
      form: linesOf(formSchema, ["steps"]), purpose: { ENQUIRY: "anyone can fill it in without signing in; it makes a lead and needs an email or phone question with a mapTo", SUBMISSION: `the signed-in ${pack.words.one}; the portal uses the first one unless a link names another` },
      step: linesOf(stepSchema), opens: "A step with opens stays closed until those fees are paid (feeIds: ids of fees under choices, only fees that are due before sending in) and those other steps of the same form are complete (steps: ids of steps). Leave it out for a step that is open from the start. Steps must not wait for each other in a circle.", question: linesOf(simpleFieldSchema, ["type"]), questionTypes: Object.entries(FIELD_TYPES).map(([type, name]) => ({ type, name, ...(CHOICE_TYPES.has(type as never) ? { needs: "options" } : type === "repeat" ? { needs: "fields: list of question; also minItems, maxItems, itemLabel" } : type === "file" ? { only: "in a SUBMISSION form" } : {}) })),
      condition: takes(jsonSchemaOf(conditionSchema)), rule: linesOf(ruleSchema), mapTo: pack.mapTargets.map((target) => ({ mapTo: target.key, name: `${target.label} (${target.group})`, ...(target.types ? { types: target.types } : {}) })), mapToMore: `The part choices has the workspace's own fields: of the lead under leadFields, of the ${pack.record} under recordFields.`,
      example: { id: "apply", name: "Application", purpose: "SUBMISSION", submitLabel: "Send in my application", steps: [{ id: "you", title: "About you", fields: [{ key: "firstName", type: "text", label: "First name", required: true, width: "half", mapTo: "lead.firstName" }, { key: "works", type: "yesno", label: "Do you work now?" }, { key: "employer", type: "text", label: "Where do you work?", showIf: { rules: [{ field: "works", is: "equals", value: true }] } }] }] },
    };
  }
  if (part === "overview") return {
    parts: Object.entries(KIT_PARTS).map(([key, about]) => ({ part: key, about })),
    howItWorks: [
      "A portal has one draft. Every change here goes to the draft; nobody outside sees it. Staging shows a numbered version to testers. Live is what the world sees: a workspace admin publishes it, in the CRM.",
      "The draft holds: theme, site (name, logo, search text, CSS), menus, languages and translations, shared parts, pages and forms.",
      "create_portal makes a complete simple portal of the chosen kind: change what is there instead of starting from nothing.",
      "edit_portal needs the revision you last saw. If somebody else changed the portal in between, nothing is saved: read again what you change.",
      "Problems of level mustFix stop publishing to live; lookAt are worth a look.",
    ],
    pages: linesOf(pageSchema, ["sections"]), pageKinds: PAGE_KINDS, param: "programme: /<path>/<programme id> shows that programme; submission: the page of one application or request",
    limits: { blocks: MAX_NODES, deep: MAX_DEPTH, megabytes: MAX_DOCUMENT_BYTES / 1024 / 1024, pages: 200, sharedParts: 100, forms: 30, stepsPerForm: 20, questionsPerStep: 80, editsPerCall: MAX_EDITS, pictureMegabytes: 10, fontMegabytes: 2, pdfMegabytes: 20 },
    pathsInUse: [...RESERVED_PATHS], languages: Object.keys(LANGUAGE_NAMES),
    never: "Not possible here: publishing to live, web addresses, payments and fees, how people sign in, testers, deleting a portal, and anything about the people who applied.",
  };
  return {};
}
export const MAX_EDITS = 100;
