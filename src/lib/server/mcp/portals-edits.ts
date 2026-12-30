import { PORTAL_ICON_NAMES } from "@/components/portal-site/icon-names";
import { BLOCK_TYPES, blockDefinition, newId, type PortalNode } from "@/lib/portals/blocks";
import { cleanPortalCss } from "@/lib/portals/custom-css";
import { allNodes, documentSchema, MAX_DEPTH, menuItemSchema, pageSchema, walkNodes, type DocumentIssue, type PortalDocument, type PortalPage } from "@/lib/portals/document";
import { addPage, canPlace, changeNode, changePage, copyNodes, duplicateNode, duplicatePage, findNode, freePath, insertNode, moveNode, removeNode, removePage, shareNode, unshareNode, type Place } from "@/lib/portals/edit";
import { FIELD_TYPES, fieldSchema, formSchema, simpleFieldSchema, stepSchema, type PortalForm } from "@/lib/portals/forms";
import { cleanPortalHtml, type PortalHtmlKind } from "@/lib/portals/html";
import { EDITS, jsonSchemaOf, schemaAt, settingsOf, takes, type EditDefinition, type EditName } from "@/lib/portals/kit";
import { packOf, type MapTarget } from "@/lib/portals/packs";
import { translatableTexts } from "@/lib/portals/problems";
import { STARTER_LOOKS } from "@/lib/portals/starters";
import { nodeStyleSchema, themeSchema } from "@/lib/portals/style";
import { ToolError } from "@/mcp/types";
import type { z } from "zod";

// The changes an AI app makes to a portal's draft (docs/crm/modules/mcp.md). Each is checked where it stands, so
// that a refusal names the block and the setting and says what would be right. Nothing is saved here: the whole new
// document goes back, or one ToolError and nothing.

type Raw = Record<string, unknown>;
type Tree = PortalNode[];
export type EditContext = {
  packKey: string;
  /** Keys of the workspace's own lead fields this account may use. */
  leadFields: ReadonlySet<string>;
  /** The workspace's own fields of the application or opportunity it becomes. */
  recordFields?: readonly MapTarget[];
  /** Checklist items files can belong to. */
  documentIds: ReadonlySet<string>;
  privacy?: { consentText?: string | null; marketingText?: string | null; guardianText?: string | null };
  stageWords?: Record<string, { label: string; text?: string; hidden?: boolean }>;
  shownFields?: ReadonlyArray<{ label?: string }>;
  interviewText?: string;
};
export type EditResult = { document: PortalDocument; /** What was left out or needs a look, in words. */ notes: string[] };

const isObject = (value: unknown): value is Raw => !!value && typeof value === "object" && !Array.isArray(value);
const quote = (value: unknown) => `"${String(value).slice(0, 60)}"`;
const MOST_PROBLEMS = 10, MOST_NOTES = 25;
const ICONS = new Set<string>(PORTAL_ICON_NAMES);

/** The nearest of the names, for a mistyped one. */
export function nearest(word: string, names: readonly string[]): string | null {
  const low = word.toLowerCase();
  const same = names.find((name) => name.toLowerCase() === low);
  if (same) return same;
  const far = (from: string, to: string) => {
    let row = Array.from({ length: to.length + 1 }, (_, at) => at);
    for (let at = 1; at <= from.length; at += 1) { const next = [at]; for (let on = 1; on <= to.length; on += 1) next[on] = Math.min(next[on - 1] + 1, row[on] + 1, row[on - 1] + (from[at - 1] === to[on - 1] ? 0 : 1)); row = next; }
    return row[to.length];
  };
  const best = names.map((name) => ({ name, far: name.toLowerCase().includes(low) || low.includes(name.toLowerCase()) ? 1 : far(low.slice(0, 40), name.toLowerCase()) })).sort((first, second) => first.far - second.far)[0];
  return best && best.far <= Math.max(2, Math.floor(word.length / 3)) ? best.name : null;
}
const SEE: Record<string, string> = { link: "a link such as { to: \"page\", pageId: \"about\" } (kit part links)", colour: "a colour of the theme such as \"primary\", or one such as #1f6feb", style: "a style (kit part style)", condition: "a condition (kit part forms)", question: "a question (kit part forms)", step: "a step (kit part forms)" };
const right = (schema: ReturnType<typeof schemaAt>) => { const words = takes(schema); return SEE[words] ?? words; };
const at = (value: unknown, path: readonly PropertyKey[]): unknown => path.reduce<unknown>((inner, key) => (inner && typeof inner === "object" ? (inner as Raw)[key as string] : undefined), value);

/** What is wrong with a value, by its own definition: which setting, and what it takes. */
export function shapeProblems(schema: z.ZodType, value: unknown, where: string, noun = "setting"): string[] {
  const checked = schema.safeParse(value);
  if (checked.success) return [];
  const json = jsonSchemaOf(schema), out: string[] = [];
  for (const issue of checked.error.issues) {
    const path = issue.path.map(String).join(".");
    if (issue.code === "unrecognized_keys") {
      const names = settingsOf(schemaAt(json, issue.path) ?? {}).map((setting) => setting.name);
      for (const key of issue.keys) {
        const near = nearest(key, names);
        const hint = HINTS[key] ?? (noun === "setting" && !path && STYLE_NAMES.includes(key) ? `The look goes into style, not into props.` : near ? `Did you mean "${near}"?` : names.length ? `It takes: ${names.join(", ")}.` : "It has no settings.");
        out.push(`${where}: there is no ${noun} ${quote(path ? `${path}.${key}` : key)}. ${hint}`);
      }
      continue;
    }
    const wanted = schemaAt(json, issue.path), missing = at(value, issue.path) === undefined;
    if (!issue.path.length) out.push(`${where}: ${issue.message}`);
    else if (!wanted || issue.code === "custom") out.push(`${where}: ${noun} ${quote(path)}: ${issue.message}`);
    else out.push(`${where}: ${noun} ${quote(path)} ${missing ? "is missing" : "isn't right"}. It takes: ${right(wanted)}.`);
  }
  return [...new Set(out)];
}
const STYLE_NAMES = settingsOf(schemaAt(jsonSchemaOf(nodeStyleSchema), ["base"]) ?? {}).map((setting) => setting.name);
const HINTS: Record<string, string> = {
  analytics: "Google Analytics and Meta Pixel are set by a person, in the CRM.", className: "Use style, or CSS with .pn-<block id>.", class: "Use style, or CSS with .pn-<block id>.", href: "Use link.", src: "Use assetId with the id of a file of this portal.",
  backgroundColor: "Use background.", borderRadius: "Use radius.", boxShadow: "Use shadow.", flexDirection: "Use direction.", alignItems: "Use align.", justifyContent: "Use justify.", type: "Choose the block's type outside props.",
};

/** Tags and attributes that were in what was sent and aren't in what is kept. */
export function droppedFromHtml(source: string, kind: PortalHtmlKind): string[] {
  const kept = cleanPortalHtml(source, kind);
  const names = (html: string, pattern: RegExp) => new Set([...html.matchAll(pattern)].map((match) => match[1].toLowerCase()));
  const tag = /<([a-z][a-z0-9-]*)/gi, attribute = /\s([a-z][a-z0-9:-]*)\s*=\s*["']/gi;
  const same: Record<string, string> = { b: "strong", i: "em", strike: "s", del: "s", ins: "u" };
  const inTags = (html: string) => [...html.matchAll(/<[a-z][^>]*>/gi)].map((match) => match[0]).join(" ");
  const tags = names(kept, tag), attributes = names(inTags(kept), attribute);
  return [...[...names(source, tag)].filter((name) => !tags.has(name) && !tags.has(same[name] ?? "")).map((name) => `<${name}>`), ...[...names(inTags(source), attribute)].filter((name) => !attributes.has(name))].slice(0, 12);
}

/** A phone number or email of a link is hidden from most AI apps: sent back empty, it stays what it was. */
function keepHidden(value: unknown, old: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry, index) => keepHidden(entry, Array.isArray(old) ? (isObject(entry) && typeof entry.id === "string" ? old.find((other) => isObject(other) && other.id === entry.id) : old[index]) : undefined));
  if (!isObject(value)) return value;
  if ((value.to === "phone" || value.to === "email") && value[value.to] === null && isObject(old) && old.to === value.to) return { ...value, [value.to]: old[value.to] };
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, keepHidden(inner, isObject(old) ? old[key] : undefined)]));
}
const withId = <T extends Raw>(value: T): T => (value.id === undefined || value.id === null || value.id === "" ? { ...value, id: newId() } : value);
const listWithIds = (value: unknown) => (Array.isArray(value) ? value.map((entry) => (isObject(entry) ? withId(entry) : entry)) : value);
/** Changes from the second into the first; null takes a value away. */
function merge(base: Raw, change: Raw, deep: number): Raw {
  const out: Raw = { ...base };
  for (const [key, value] of Object.entries(change)) {
    if (value === null) delete out[key];
    else out[key] = deep > 0 && isObject(value) && isObject(out[key]) && !("to" in value) ? merge(out[key] as Raw, value, deep - 1) : value;
  }
  return out;
}
const cleanPath = (value: unknown) => (typeof value === "string" ? value.trim().replace(/^\/+|\/+$/g, "") : value);

class Changes {
  problems: string[] = [];
  notes = new Set<string>();
  private readonly before = new Map<string, PortalNode>();
  constructor(public document: PortalDocument, private readonly context: EditContext) { for (const node of allNodes(document)) this.before.set(node.id, node); }

  say(problem: string) { this.problems.push(problem); }
  note(text: string) { this.notes.add(text); }
  private check(schema: z.ZodType, value: unknown, where: string, noun?: string) { const found = shapeProblems(schema, value, where, noun); this.problems.push(...found); return !found.length; }

  // ---- Blocks ----
  /** A block as it was sent, checked and with its ids. `keepable`: blocks that { keep } may name here. */
  private readNode(raw: unknown, parentType: string | null, trail: string, keepable: Map<string, PortalNode>, depth = 1): PortalNode | null {
    if (depth > MAX_DEPTH + 4) { this.say(`${trail}: blocks are nested more than ${MAX_DEPTH} deep.`); return null; }
    if (!isObject(raw)) { this.say(`${trail}: a block is { type, props, style?, children? }.`); return null; }
    if ("keep" in raw) {
      const kept = keepable.get(String(raw.keep));
      if (!kept || Object.keys(raw).length > 1) { this.say(kept ? `${trail}: { keep } stands alone; use change_block to change that block.` : `${trail}: there is no block ${quote(raw.keep)} in what you replace, or it is kept twice. Use move_block to bring one from elsewhere.`); return null; }
      walkNodes([kept], (node) => keepable.delete(node.id));
      this.placeable(kept.type, parentType, trail);
      return kept;
    }
    const type = String(raw.type ?? ""), definition = blockDefinition(type);
    if (!definition) { const near = nearest(type, BLOCK_TYPES); this.say(`${trail}: there is no block type ${quote(type)}. ${near ? `Did you mean "${near}"? ` : ""}The types: ${BLOCK_TYPES.join(", ")}.`); return null; }
    const id = raw.id === undefined || raw.id === null ? newId() : raw.id, where = `${trail ? `${trail} > ` : ""}${type}${raw.id ? ` ${quote(raw.id)}` : ""}`;
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) { this.say(`${where}: an id has letters, numbers, - and _ only.`); return null; }
    const extra = Object.keys(raw).filter((key) => !["id", "type", "name", "props", "style", "children"].includes(key));
    if (extra.length) { const own = settingsOf(jsonSchemaOf(definition.props)).map((setting) => setting.name); this.say(`${where}: ${extra.map(quote).join(", ")} can't stand here. ${extra.some((key) => own.includes(key)) ? "Settings go into props." : extra.some((key) => STYLE_NAMES.includes(key)) ? "The look goes into style.base." : "A block has id, type, name, props, style and children."}`); }
    this.placeable(type, parentType, where);
    const old = this.before.get(id);
    const props = this.readProps(type, keepHidden(raw.props ?? {}, old?.props), where);
    const style = raw.style === undefined || raw.style === null ? (old ? undefined : structuredClone(definition.make().style)) : raw.style;
    if (style !== undefined) this.check(nodeStyleSchema, style, `${where}: style`, "value");
    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 80) : undefined;
    if (raw.children !== undefined && !Array.isArray(raw.children)) { this.say(`${where}: children is a list of blocks.`); return null; }
    const given = (raw.children ?? []) as unknown[];
    if (given.length && !definition.children) { this.say(`${where}: nothing can go inside "${type}". These hold other blocks: ${BLOCK_TYPES.filter((entry) => blockDefinition(entry)!.children === "any").join(", ")}.`); return null; }
    const children = given.map((child, index) => this.readNode(child, type, `${where} > ${index + 1}`, keepable, depth + 1)).filter((child): child is PortalNode => !!child);
    return { id, type, ...(name ? { name } : {}), props, ...(isObject(style) && Object.keys(style).length ? { style } : {}), ...(definition.children ? { children } : {}) } as PortalNode;
  }
  private placeable(type: string, parentType: string | null, where: string) {
    const definition = blockDefinition(type)!, parent = parentType ? blockDefinition(parentType) : null;
    if (type === "section" && parent) this.say(`${where}: a section can't go inside another block. It stands on the page itself; use box, columns or grid here.`);
    if (definition.parents && (!parent || !definition.parents.includes(parent.type))) this.say(`${where}: "${type}" only goes inside ${definition.parents.join(", ")}.`);
    else if (parent && Array.isArray(parent.children) && !parent.children.includes(type)) this.say(`${where}: "${parent.type}" only holds ${parent.children.join(", ")}.${parent.children.length === 1 ? ` Put it inside a "${parent.children[0]}".` : ""}`);
  }
  private readProps(type: string, raw: unknown, where: string): Raw {
    if (!isObject(raw)) { this.say(`${where}: props is a list of settings with their values.`); return {}; }
    const props: Raw = { ...raw };
    if ("items" in props) props.items = listWithIds(props.items);
    if ("rows" in props) props.rows = Array.isArray(props.rows) ? props.rows.map((row) => (Array.isArray(row) ? { id: newId(), cells: row } : isObject(row) ? withId(row) : row)) : props.rows;
    if (!this.check(blockDefinition(type)!.props, props, where)) return props;
    for (const icon of [type === "icon" ? props.name : null, props.icon]) if (typeof icon === "string" && !ICONS.has(icon)) { const near = nearest(icon, PORTAL_ICON_NAMES); this.note(`${where}: there is no icon ${quote(icon)}, so a circle shows. ${near ? `Perhaps "${near}". ` : ""}The kit part icons has the names.`); }
    if ((type === "text" || type === "html") && typeof props.html === "string") this.htmlNote(props.html, type, where);
    return props;
  }
  private htmlNote(html: string, kind: PortalHtmlKind, where: string) {
    const dropped = droppedFromHtml(html, kind);
    if (dropped.length) this.note(`${where}: taken out of the HTML: ${dropped.join(", ")}.`);
  }
  private node(id: unknown, what = "block") {
    const found = findNode(this.document, String(id));
    if (!found) this.say(`There is no ${what} ${quote(id)} in the draft. get_portal_content shows the ids.`);
    return found;
  }
  private page(id: unknown): PortalPage | null {
    const page = this.document.pages.find((entry) => entry.id === id);
    if (!page) this.say(`There is no page ${quote(id)}. The pages: ${this.document.pages.slice(0, 40).map((entry) => `${entry.id} (/${entry.path})`).join(", ")}.`);
    return page ?? null;
  }
  /** Where it should go, from what was asked. */
  private place(input: Raw): (Place & { final?: boolean }) | null {
    const asked = ["pageId", "insideId", "beforeId", "afterId"].filter((key) => input[key] !== undefined);
    if (asked.length !== 1) { this.say("Say where with one of pageId, insideId, beforeId and afterId."); return null; }
    if (input.pageId !== undefined) { const page = this.page(input.pageId); return page && { pageId: page.id, index: input.at === undefined ? page.sections.length : Number(input.at), final: input.at !== undefined }; }
    const beside = asked[0] !== "insideId", found = this.node(input[asked[0]]);
    if (!found) return null;
    if (!beside) return { parentId: found.node.id, index: input.at === undefined ? found.node.children?.length ?? 0 : Number(input.at), final: input.at !== undefined };
    const index = found.index + (input.afterId !== undefined ? 1 : 0);
    if (found.parent) return { parentId: found.parent.id, index };
    if (found.pageId) return { pageId: found.pageId, index };
    this.say(`${quote(found.node.id)} is the whole of a shared part, so nothing can stand beside it. Put it inside (insideId).`);
    return null;
  }
  private fits(type: string, place: Place): boolean {
    const reason = canPlace(this.document, type, place);
    if (reason) {
      const holder = "parentId" in place ? blockDefinition(findNode(this.document, place.parentId)?.node.type ?? "") : null, needs = blockDefinition(type)?.parents;
      this.say(`${type}: ${reason}.${needs ? ` It goes inside ${needs.join(", ")}.` : Array.isArray(holder?.children) ? ` "${holder.type}" holds only ${holder.children.join(", ")}.` : type === "section" ? " Put it straight on a page (pageId)." : ""}`);
    }
    return !reason;
  }

  // ---- Pages ----
  private keepableOf(nodes: Tree) { const map = new Map<string, PortalNode>(); walkNodes(nodes, (node) => map.set(node.id, node)); return map; }
  private readSections(raw: unknown, where: string, old: Tree = []): Tree {
    if (!Array.isArray(raw)) { this.say(`${where}: sections is a list of blocks.`); return []; }
    const keepable = this.keepableOf(old);
    return raw.map((entry, index) => this.readNode(entry, null, `${where} > ${index + 1}`, keepable)).filter((node): node is PortalNode => !!node);
  }
  private readPage(raw: Raw, where: string, old: Tree = []): PortalPage | null {
    const { sections, ...rest } = raw;
    this.check(pageSchema, { ...rest, sections: [] }, where);
    const made = this.readSections(sections ?? [], where, old);
    return this.problems.length ? null : { ...pageSchema.parse({ ...rest, sections: [] }), sections: made };
  }

  // ---- Forms ----
  private form(id: unknown): PortalForm | null {
    const form = this.document.forms.find((entry) => entry.id === id);
    if (!form) this.say(`There is no form ${quote(id)}. The forms: ${this.document.forms.map((entry) => `${entry.id} (${entry.name})`).join(", ") || "none"}.`);
    return form ?? null;
  }
  private step(form: PortalForm, id: unknown) {
    const index = form.steps.findIndex((entry) => entry.id === id);
    if (index < 0) this.say(`The form ${quote(form.name)} has no step ${quote(id)}. Its steps: ${form.steps.map((entry) => `${entry.id} (${entry.title})`).join(", ")}.`);
    return index;
  }
  private readQuestion(raw: unknown, where: string, inner = false): Raw | null {
    if (!isObject(raw)) { this.say(`${where}: a question is { key, type, label, … }.`); return null; }
    const field = withId(raw), name = `${where} > question ${quote(field.key ?? field.label ?? "")}`, types = Object.keys(FIELD_TYPES);
    if (typeof field.type !== "string" || !types.includes(field.type) || (inner && field.type === "repeat")) { const near = typeof field.type === "string" ? nearest(field.type, types) : null; this.say(`${name}: there is no question type ${quote(field.type ?? "")}${inner ? " inside a repeating group" : ""}. ${near ? `Did you mean "${near}"? ` : ""}The types: ${types.join(", ")}.`); return null; }
    if (Array.isArray(field.options)) field.options = field.options.map((option) => (typeof option === "string" ? { value: option.slice(0, 120), label: option } : option));
    if (field.type === "repeat") {
      const { fields, ...rest } = field;
      if (!Array.isArray(fields) || !fields.length) { this.say(`${name}: a repeating group needs fields, the questions in it.`); return null; }
      field.fields = fields.map((entry) => this.readQuestion(entry, name, true));
      this.check(fieldSchema.options[0], { ...rest, fields: [{ id: "x", key: "x", type: "text", label: "x" }] }, name);
    } else this.check(simpleFieldSchema, field, name);
    if (typeof field.mapTo === "string") this.checkTarget(field.mapTo, field.type, name);
    if (typeof field.documentTypeId === "string" && !this.context.documentIds.has(field.documentTypeId)) this.say(`${name}: there is no document type ${quote(field.documentTypeId)}. get_portal_kit with part choices has them; leave it out for a document of its own name.`);
    return field;
  }
  private checkTarget(target: string, type: string, where: string) {
    const known = [...packOf(this.context.packKey).mapTargets, ...(this.context.recordFields ?? [])], found = known.find((entry) => entry.key === target);
    const custom = target.startsWith("lead.custom.") ? target.slice("lead.custom.".length) : null;
    if (!found && !(custom !== null && this.context.leadFields.has(custom))) this.say(`${where}: an answer can't go to ${quote(target)}. Possible: ${packOf(this.context.packKey).mapTargets.map((entry) => entry.key).join(", ")}, or a mapTo under leadFields or recordFields in the kit part choices.`);
    else if (found?.types && !found.types.includes(type)) this.say(`${where}: only a question of type ${found.types.join(" or ")} can go to ${target}.`);
  }
  private readStep(raw: unknown, where: string): Raw | null {
    if (!isObject(raw)) { this.say(`${where}: a step is { title, fields }.`); return null; }
    const step = withId(raw), name = `${where} > step ${quote(step.title ?? step.id)}`;
    if (step.fields !== undefined && !Array.isArray(step.fields)) { this.say(`${name}: fields is a list of questions.`); return null; }
    this.check(stepSchema, { ...step, fields: [] }, name);
    return { ...step, fields: ((step.fields ?? []) as unknown[]).map((field) => this.readQuestion(field, name)) };
  }
  private putForm(raw: Raw, index: number | null) {
    const where = `form ${quote(raw.name ?? raw.id)}`, steps = Array.isArray(raw.steps) ? raw.steps.map((step) => this.readStep(step, where)) : raw.steps;
    if (!Array.isArray(steps) || !steps.length) { this.say(`${where}: steps is a list with at least one step.`); return; }
    if (this.problems.length || !this.check(formSchema, { ...raw, steps }, where)) return;
    const form = formSchema.parse({ ...raw, steps });
    this.document = { ...this.document, forms: index === null ? [...this.document.forms, form] : this.document.forms.map((entry, position) => (position === index ? form : entry)) };
  }
  private changeForm(form: PortalForm, next: Raw) { this.putForm(next, this.document.forms.indexOf(form)); }
  private question(form: PortalForm, key: string): { step: number; field: number; inner: number | null } | null {
    const [outer, inside] = key.split(".");
    for (const [step, entry] of form.steps.entries()) {
      const field = entry.fields.findIndex((question) => question.key === outer);
      if (field < 0) continue;
      const question = entry.fields[field];
      if (inside === undefined) return { step, field, inner: null };
      const inner = question.type === "repeat" ? question.fields.findIndex((part) => part.key === inside) : -1;
      if (inner >= 0) return { step, field, inner };
    }
    this.say(`The form ${quote(form.name)} has no question with the key ${quote(key)}. Its questions: ${form.steps.flatMap((entry) => entry.fields.map((question) => question.key)).join(", ") || "none"}.`);
    return null;
  }

  // ---- Every change ----
  run(name: EditName, input: Raw): void {
    const { document } = this;
    switch (name) {
      case "theme": {
        const look = input.look === undefined ? null : STARTER_LOOKS.find((entry) => entry.key === input.look);
        if (look === undefined) return this.say(`There is no look ${quote(input.look)}. The looks: ${STARTER_LOOKS.map((entry) => entry.key).join(", ")}.`);
        if (input.set !== undefined && !isObject(input.set)) return this.say("set holds the parts of the theme that change.");
        const theme = merge((look?.theme ?? document.theme) as unknown as Raw, (input.set ?? {}) as Raw, 1);
        if (this.check(themeSchema, theme, "theme")) this.document = { ...document, theme: themeSchema.parse(theme) };
        return;
      }
      case "site": {
        const site = merge(document.site as unknown as Raw, input, 0);
        if (this.check(documentSchema.shape.site, site, "site")) this.document = { ...document, site: documentSchema.shape.site.parse(site) };
        return;
      }
      case "css": {
        const css = input.add && document.site.css ? `${document.site.css}\n${input.css}` : String(input.css), cleaned = cleanPortalCss(String(input.css));
        if (css.length > 60000) return this.say("The CSS is longer than 60000 characters.");
        for (const problem of cleaned.problems) this.note(`CSS: ${problem}.`);
        if (String(input.css).trim() && !cleaned.css) this.note("CSS: nothing of it could be used.");
        this.document = { ...document, site: { ...document.site, css } };
        return;
      }
      case "menus": {
        const menus: Raw = { ...document.menus };
        for (const key of ["header", "footer", "account"] as const) {
          const given = input[key];
          if (given === undefined) continue;
          const items = (given as unknown[]).map((entry) => { if (!isObject(entry)) return entry; const item = withId(entry); return keepHidden({ ...item, ...(item.items === undefined ? {} : { items: listWithIds(item.items) }) }, Object.values(document.menus).flat().find((old) => old.id === item.id)); });
          items.forEach((entry, index) => this.check(menuItemSchema, entry, `${key} menu, item ${index + 1}`));
          menus[key] = items;
        }
        if (!this.problems.length && this.check(documentSchema.shape.menus, menus, "menus")) this.document = { ...document, menus: documentSchema.shape.menus.parse(menus) };
        return;
      }
      case "header_footer": {
        const next = { ...document };
        for (const key of ["headerPartId", "footerPartId"] as const) {
          if (input[key] === undefined) continue;
          if (input[key] === null) { delete next[key]; continue; }
          if (!this.part(input[key])) return;
          next[key] = String(input[key]);
        }
        this.document = next;
        return;
      }
      case "languages": {
        const main = (input.main as string | undefined) ?? document.languages.main, others = [...new Set((input.others as string[] | undefined) ?? document.languages.others)].filter((code) => code !== main);
        if (!this.check(documentSchema.shape.languages, { main, others }, "languages")) return;
        const translations = Object.fromEntries(Object.entries(document.translations).filter(([code]) => others.includes(code))), gone = Object.keys(document.translations).filter((code) => !others.includes(code));
        if (gone.length) this.note(`The translations in ${gone.join(", ")} went with the language.`);
        this.document = { ...document, languages: { main, others }, translations };
        return;
      }
      case "translations": {
        const language = String(input.language), texts = input.texts as Array<{ key: string; text: string }>;
        if (!document.languages.others.includes(language)) return this.say(`${quote(language)} isn't one of the portal's other languages (${document.languages.others.join(", ") || "none yet"}). Add it with the change languages first.`);
        const known = new Map(translatableTexts(document, this.context.privacy, this.context.stageWords, this.context.interviewText, this.context.shownFields).map((entry) => [entry.key, entry.text])), words = { ...document.translations[language] };
        const wrong = texts.filter((entry) => !known.has(entry.key) && !(entry.key in words));
        if (wrong.length) return this.say(`There is no text with the key ${wrong.slice(0, 5).map((entry) => quote(entry.key)).join(", ")}${wrong.length > 5 ? ` and ${wrong.length - 5} more` : ""}. get_portal_content with what TRANSLATIONS has the keys.`);
        for (const { key, text } of texts) {
          if (!text.trim()) { delete words[key]; continue; }
          if (key.endsWith(".html")) this.htmlNote(text, findNode(document, key.slice(0, -5))?.node.type === "html" ? "html" : "text", `${language}, ${key}`);
          words[key] = text;
        }
        this.document = { ...document, translations: { ...document.translations, [language]: words } };
        return;
      }
      case "add_page": {
        if (!isObject(input.page)) return this.say("page is { title, path, sections, … }.");
        const raw = withId({ ...input.page });
        raw.path = raw.path === undefined ? freePath(document, String(raw.title ?? "page")) : cleanPath(raw.path);
        if (document.pages.some((page) => page.id === raw.id)) return this.say(`There is a page ${quote(raw.id)} already. Use change_page, or another id.`);
        const page = this.readPage(raw, `page ${quote(raw.title ?? raw.id)}`);
        if (page) this.document = addPage(document, page, input.at as number | undefined).document;
        return;
      }
      case "change_page": {
        const page = this.page(input.pageId);
        if (!page) return;
        if (!isObject(input.set)) return this.say("set holds the page settings that change.");
        if ("id" in input.set) return this.say("The id of a page stays: links go to it.");
        const { sections, ...rest } = input.set, next = merge({ ...page, sections: undefined } as unknown as Raw, { ...rest, ...("path" in rest ? { path: cleanPath(rest.path) } : {}) }, 0);
        delete next.sections;
        if (sections === undefined) { if (this.check(pageSchema, { ...next, sections: [] }, `page ${quote(page.title)}`)) this.document = { ...document, pages: document.pages.map((entry) => entry.id === page.id ? { ...pageSchema.parse({ ...next, sections: [] }), sections: page.sections } : entry) }; return; }
        const made = this.readPage({ ...next, sections }, `page ${quote(page.title)}`, page.sections);
        if (made) this.document = { ...document, pages: document.pages.map((entry) => (entry.id === page.id ? made : entry)) };
        return;
      }
      case "copy_page": {
        const page = this.page(input.pageId), copy = page && duplicatePage(document, page.id);
        if (!copy) return;
        this.document = changePage(copy.document, copy.id, { ...(input.title ? { title: String(input.title) } : {}), ...(input.path !== undefined ? { path: cleanPath(input.path) as string } : input.title ? { path: freePath(document, String(input.title)) } : {}) });
        return;
      }
      case "move_page": {
        const page = this.page(input.pageId);
        if (!page) return;
        const rest = document.pages.filter((entry) => entry.id !== page.id), to = Math.min(Number(input.at), rest.length);
        this.document = { ...document, pages: [...rest.slice(0, to), page, ...rest.slice(to)] };
        return;
      }
      case "remove_page": if (this.page(input.pageId)) this.document = removePage(document, String(input.pageId)); return;
      case "add_blocks": {
        const place = this.place(input);
        if (!place) return;
        const parent = "parentId" in place ? findNode(document, place.parentId)!.node : null, none = new Map<string, PortalNode>();
        const nodes = (input.blocks as unknown[]).map((raw, index) => this.readNode(raw, parent?.type ?? null, `block ${index + 1}`, none)).filter((node): node is PortalNode => !!node);
        if (this.problems.length || !nodes.every((node) => this.fits(node.type, place))) return;
        nodes.forEach((node, index) => { this.document = insertNode(this.document, node, { ...place, index: place.index + index }); });
        return;
      }
      case "change_block": {
        const found = this.node(input.blockId);
        if (!found) return;
        const { node } = found, where = `${node.type} ${quote(node.id)}`;
        if (input.props !== undefined && !isObject(input.props)) return this.say(`${where}: props holds the settings that change.`);
        if (input.style !== undefined && input.style !== null && !isObject(input.style)) return this.say(`${where}: style holds { base, tablet, phone, hover, animation, dark }.`);
        const next: PortalNode = { ...node };
        if (input.props) {
          const change = keepHidden(input.props, node.props) as Raw;
          next.props = this.readProps(node.type, merge(node.props, change, 0), where);
        }
        if (input.style === null) delete next.style;
        else if (input.style) { const style = merge((node.style ?? {}) as Raw, input.style as Raw, 1); if (this.check(nodeStyleSchema, style, `${where}: style`, "value")) { if (Object.keys(style).length) next.style = style as PortalNode["style"]; else delete next.style; } }
        if (input.name === null) delete next.name; else if (input.name) next.name = String(input.name).slice(0, 80);
        if (!this.problems.length) this.document = changeNode(document, node.id, () => next);
        return;
      }
      case "replace_block": {
        const found = this.node(input.blockId);
        if (!found) return;
        if (isObject(input.block) && "keep" in input.block) return this.say("block is the new block; { keep } only goes inside it.");
        const next = this.readNode(isObject(input.block) && input.block.id === undefined ? { ...input.block, id: found.node.id } : input.block, found.parent?.type ?? null, "", this.keepableOf(found.node.children ?? []));
        if (!next || this.problems.length) return;
        this.document = changeNode(document, found.node.id, () => next);
        return;
      }
      case "move_block": {
        const found = this.node(input.blockId), place = found && this.place(input);
        if (!found || !place) return;
        if (!found.parent && found.partId) return this.say(`${quote(found.node.id)} is the whole of a shared part and can't be moved out of it. Copy it with add_blocks, or remove the part.`);
        if ("parentId" in place && (place.parentId === found.node.id || findNode(document, place.parentId)?.trail.some((entry) => entry.id === found.node.id))) return this.say("A block can't go inside itself.");
        if (!this.fits(found.node.type, place)) return;
        const sameList = "pageId" in place ? found.pageId === place.pageId && !found.parent : found.parent?.id === place.parentId;
        // `at` is where it ends up; the function counts places before it is taken out.
        this.document = moveNode(document, found.node.id, { ...place, index: place.final && sameList && found.index < place.index ? place.index + 1 : place.index });
        return;
      }
      case "copy_block": {
        const found = this.node(input.blockId);
        if (!found) return;
        if (!["pageId", "insideId", "beforeId", "afterId"].some((key) => input[key] !== undefined)) {
          const copy = duplicateNode(document, found.node.id);
          if (!copy) return this.say(`${quote(found.node.id)} is the whole of a shared part. Say where the copy goes.`);
          this.document = copy.document;
          return;
        }
        const place = this.place(input);
        if (place && this.fits(found.node.type, place)) this.document = insertNode(document, copyNodes([found.node]).nodes[0], place);
        return;
      }
      case "remove_block": {
        const found = this.node(input.blockId);
        if (!found) return;
        if (!found.parent && found.partId) return this.say(`${quote(found.node.id)} is the whole of the shared part ${quote(found.partId)}. Use remove_part.`);
        this.document = removeNode(document, found.node.id);
        return;
      }
      case "add_part": {
        if (!isObject(input.part)) return this.say("part is { name, node }.");
        const { node, ...rest } = withId(input.part), where = `shared part ${quote(rest.name ?? rest.id)}`;
        if (document.parts.some((part) => part.id === rest.id)) return this.say(`There is a shared part ${quote(rest.id)} already. Use change_part, or another id.`);
        const made = this.readNode(node, null, where, new Map());
        this.check(documentSchema.shape.parts.element, { ...rest, node: { id: "x", type: "divider", props: {} } }, where);
        if (made && !this.problems.length) this.document = { ...document, parts: [...document.parts, { id: String(rest.id), name: String(rest.name).trim(), node: made }] };
        return;
      }
      case "change_part": {
        const part = this.part(input.partId);
        if (!part) return;
        const node = input.node === undefined ? part.node : this.readNode(isObject(input.node) && input.node.id === undefined ? { ...input.node, id: part.node.id } : input.node, null, `shared part ${quote(part.name)}`, this.keepableOf(part.node.children ?? []));
        const name = input.name === undefined ? part.name : String(input.name).trim();
        if (!name || name.length > 80) return this.say("The name of a shared part has 1 to 80 characters.");
        if (node && !this.problems.length) this.document = { ...document, parts: document.parts.map((entry) => (entry.id === part.id ? { ...entry, name, node } : entry)) };
        return;
      }
      case "remove_part": {
        const part = this.part(input.partId);
        if (!part) return;
        const next = { ...document, parts: document.parts.filter((entry) => entry.id !== part.id) };
        for (const key of ["headerPartId", "footerPartId"] as const) if (next[key] === part.id) delete next[key];
        this.document = next;
        return;
      }
      case "share_block": {
        const found = this.node(input.blockId), shared = found && shareNode(document, found.node.id, String(input.name));
        if (found && !shared) return this.say(`${quote(found.node.id)} can't be a shared part of its own.`);
        if (shared) this.document = shared.document;
        return;
      }
      case "unshare_block": {
        const found = this.node(input.blockId);
        if (!found) return;
        if (found.node.type !== "part") return this.say(`${quote(found.node.id)} isn't a block of type part.`);
        this.document = unshareNode(document, found.node.id);
        return;
      }
      case "add_form": {
        if (!isObject(input.form)) return this.say("form is { name, purpose, steps, … }.");
        const form = withId(input.form);
        if (document.forms.some((entry) => entry.id === form.id)) return this.say(`There is a form ${quote(form.id)} already. Use change_form, or another id.`);
        return this.putForm(form, null);
      }
      case "change_form": {
        const form = this.form(input.formId);
        if (!form) return;
        if (!isObject(input.set)) return this.say("set holds the settings of the form that change.");
        if ("id" in input.set) return this.say("The id of a form stays: blocks and links use it.");
        return this.changeForm(form, merge(form as unknown as Raw, input.set, 0));
      }
      case "remove_form": if (this.form(input.formId)) this.document = { ...document, forms: document.forms.filter((entry) => entry.id !== input.formId) }; return;
      case "add_step": {
        const form = this.form(input.formId);
        if (!form) return;
        const steps: unknown[] = [...form.steps];
        steps.splice(input.at === undefined ? steps.length : Number(input.at), 0, input.step);
        return this.changeForm(form, { ...form, steps });
      }
      case "change_step": case "remove_step": {
        const form = this.form(input.formId), index = form ? this.step(form, input.stepId) : -1;
        if (!form || index < 0) return;
        if (name === "remove_step") { if (form.steps.length === 1) return this.say("A form keeps at least one step. Remove the form instead."); return this.changeForm(form, { ...form, steps: form.steps.filter((_, position) => position !== index) }); }
        if (!isObject(input.set)) return this.say("set holds the settings of the step that change.");
        const set = input.set;
        return this.changeForm(form, { ...form, steps: form.steps.map((step, position) => (position === index ? { ...merge(step as unknown as Raw, set, 0), id: step.id } : step)) });
      }
      case "add_question": {
        const form = this.form(input.formId), index = form ? this.step(form, input.stepId) : -1;
        if (!form || index < 0) return;
        const fields: unknown[] = [...form.steps[index].fields];
        fields.splice(input.at === undefined ? fields.length : Number(input.at), 0, input.question);
        return this.changeForm(form, { ...form, steps: form.steps.map((step, position) => (position === index ? { ...step, fields } : step)) });
      }
      case "change_question": case "remove_question": {
        const form = this.form(input.formId), found = form && this.question(form, String(input.key));
        if (!form || !found) return;
        if (name === "change_question" && !isObject(input.set)) return this.say("set holds the settings of the question that change.");
        const change = (list: readonly unknown[], index: number) => (name === "remove_question" ? list.filter((_, position) => position !== index) : list.map((entry, position) => (position === index ? { ...merge(entry as Raw, input.set as Raw, 0), id: (entry as Raw).id } : entry)));
        return this.changeForm(form, { ...form, steps: form.steps.map((step, position) => position !== found.step ? step : { ...step, fields: found.inner === null ? change(step.fields, found.field) : step.fields.map((field, at) => (at === found.field && field.type === "repeat" ? { ...field, fields: change(field.fields, found.inner!) } : field)) }) });
      }
    }
  }
  private part(id: unknown) {
    const part = this.document.parts.find((entry) => entry.id === id);
    if (!part) this.say(`There is no shared part ${quote(id)}. The shared parts: ${this.document.parts.map((entry) => `${entry.id} (${entry.name})`).join(", ") || "none"}.`);
    return part ?? null;
  }
}

const refusal = (where: string, problems: string[], more = "") => new ToolError(`Nothing was changed. ${where}${problems.length > 1 ? `${problems.length} things are wrong:\n` : ""}${problems.slice(0, MOST_PROBLEMS).map((problem) => problems.length > 1 ? `- ${problem}` : problem).join("\n")}${problems.length > MOST_PROBLEMS ? `\n- and ${problems.length - MOST_PROBLEMS} more` : ""}${more}`);

/** Where in the portal the format's own check found something. */
export function issueWords(document: unknown, issue: DocumentIssue): string {
  const path = issue.path ? issue.path.split(".") : [], where: string[] = [];
  let here: unknown = document;
  for (const [index, key] of path.entries()) {
    here = isObject(here) || Array.isArray(here) ? (here as Raw)[key] : undefined;
    if (!isObject(here) || !/^\d+$/.test(key) || here.id === undefined) continue;
    const kind = path[index - 1];
    where.push(kind === "pages" ? `page ${quote(here.title)}` : kind === "forms" ? `form ${quote(here.name)}` : kind === "parts" ? `shared part ${quote(here.name)}` : kind === "steps" ? `step ${quote(here.title)}` : kind === "fields" ? `question ${quote(here.key)}` : typeof here.type === "string" ? `${here.type} ${quote(here.id)}` : `${kind} ${quote(here.id)}`);
  }
  return `${where.length ? `${where.join(" > ")}: ` : ""}${issue.message}.`.replace(/([.?!])\.$/, "$1");
}

/** All of the changes, one after the other, or a refusal that says what to put right. */
export function applyPortalEdits(document: PortalDocument, edits: ReadonlyArray<Raw>, context: EditContext): EditResult {
  const changes = new Changes(document, context), notes: string[] = [];
  edits.forEach((edit, index) => {
    const { do: name, ...given } = edit, where = `Change ${index + 1} (${String(name).slice(0, 40)}): `;
    const definition = (EDITS as Record<string, EditDefinition>)[String(name)];
    const after = index + 1 < edits.length ? " The changes after this one weren't looked at yet." : "";
    if (!definition) throw refusal(where, [`there is no such change. ${nearest(String(name), Object.keys(EDITS)) ? `Did you mean "${nearest(String(name), Object.keys(EDITS))}"? ` : ""}Possible: ${Object.keys(EDITS).join(", ")}.`]);
    const wrong = shapeProblems(definition.input, given, "this change", "input");
    if (!wrong.length) changes.run(name as EditName, definition.input.parse(given));
    const problems = [...wrong, ...changes.problems];
    if (problems.length) throw refusal(where, problems, after);
  });
  notes.push(...changes.notes, ...staleTranslations(document, changes.document));
  return { document: changes.document, notes: notes.length > MOST_NOTES ? [...notes.slice(0, MOST_NOTES), `and ${notes.length - MOST_NOTES} more`] : notes };
}
export const documentRefusal = (document: unknown, issues: DocumentIssue[]) => refusal("", [...new Set(issues.map((issue) => issueWords(document, issue)))]);

/** Texts that were changed while their translation stayed the old one. */
function staleTranslations(before: PortalDocument, after: PortalDocument): string[] {
  const languages = Object.entries(after.translations).filter(([, words]) => Object.keys(words).length);
  if (!languages.length) return [];
  const old = new Map(translatableTexts(before).map((entry) => [entry.key, entry.text]));
  const changed = translatableTexts(after).filter((entry) => old.has(entry.key) && old.get(entry.key) !== entry.text);
  return languages.flatMap(([language, words]) => { const keys = changed.filter((entry) => words[entry.key] !== undefined && words[entry.key] === before.translations[language]?.[entry.key]).map((entry) => entry.key); return keys.length ? [`The ${language} translation of ${keys.length === 1 ? "a text that changed is" : `${keys.length} texts that changed is`} still the old one: ${keys.slice(0, 8).join(", ")}${keys.length > 8 ? " …" : ""}.`] : []; });
}

// ---- What was made, in a few lines ----------------------------------------------------------------------------------
const plain = (value: unknown) => String(value ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
/** One line per block: its id, its type and its first words. Two spaces per level. */
export function outlineOf(nodes: readonly PortalNode[], most = 200): string[] {
  const lines: string[] = [];
  let left = 0;
  walkNodes(nodes, (node, depth) => {
    if (lines.length >= most) { left += 1; return; }
    const { props } = node, said = plain(node.name ?? props.text ?? props.title ?? props.html ?? props.place ?? props.alt ?? "");
    const more = node.type === "part" ? ` of ${props.partId}` : node.type === "enquiryForm" || node.type === "startForm" ? (props.formId ? ` with form ${props.formId}` : "") : Array.isArray(props.items) ? `, items: ${props.items.length}` : "";
    lines.push(`${"  ".repeat(depth - 1)}${node.id} ${node.type}${more}${said ? ` "${said.length > 60 ? `${said.slice(0, 60)}…` : said}"` : ""}`);
  });
  if (left) lines.push(`and ${left} more blocks`);
  return lines;
}
export const formOutline = (form: PortalForm): string[] => form.steps.flatMap((step) => [`${step.id} step "${step.title}"${step.opens?.feeIds?.length ? `, after fee ${step.opens.feeIds.join(", ")}` : ""}${step.opens?.steps?.length ? `, after step ${step.opens.steps.join(", ")}` : ""}`, ...step.fields.flatMap((field) => [`  ${field.key} ${field.type}${field.required ? ", required" : ""}${field.mapTo ? ` -> ${field.mapTo}` : ""} "${field.label.slice(0, 60)}"`, ...(field.type === "repeat" ? field.fields.map((part) => `    ${field.key}.${part.key} ${part.type} "${part.label.slice(0, 60)}"`) : [])])]);
