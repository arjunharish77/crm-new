import type { CodeCheck, ReadyWays } from "@/lib/forms/code-check";
import { blockDefinition, blockProps, type PortalLinkTarget, type PortalNode } from "./blocks";
import { cleanPortalCss } from "./custom-css";
import { allNodes, pageOfKind, pageWithBlock, walkNodes, type PortalDocument } from "./document";
import { enquiryCodeProblem } from "./enquiry-code";
import { allFields, stepsInCircle } from "./forms";
import type { DueWhen } from "./payments";
import { contrast, resolveColor } from "./style";
import { languageLabel } from "./text";
import { SAID_WORDS, saidKey } from "./said-words";
import { UI_WORDS } from "./ui-words";

// The check before publishing, for the builder and AI apps. "stop": can't be published like this. "look": worth a look.

export type PortalProblem = { level: "stop" | "look"; code: string; message: string; pageId?: string; partId?: string; nodeId?: string; formId?: string };
export type KnownThings = { assetIds?: ReadonlySet<string>; programIds?: ReadonlySet<string>; fees?: ReadonlyArray<{ id: string; name: string; dueWhen: DueWhen }>; /** Interviews can be booked on this portal. */ interviews?: boolean; /** Whether enquiries need a code, and the ways the workspace can send one. */ enquiryCode?: { check: CodeCheck; ready: ReadyWays } };

const STARTER_PRIVACY = "Replace this with your own privacy notice before you publish";

export function linksOf(value: unknown): PortalLinkTarget[] {
  if (Array.isArray(value)) return value.flatMap(linksOf);
  if (!value || typeof value !== "object") return [];
  const own = "to" in value && typeof (value as { to: unknown }).to === "string" ? [value as PortalLinkTarget] : [];
  return [...own, ...Object.values(value).flatMap(linksOf)];
}
function assetsOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(assetsOf);
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, part]) => (key === "assetId" || key === "posterId") && typeof part === "string" && part ? [part] : assetsOf(part));
}

export function portalProblems(document: PortalDocument, known: KnownThings = {}): PortalProblem[] {
  const out: PortalProblem[] = [];
  const pageIds = new Set(document.pages.map((page) => page.id)), formById = new Map(document.forms.map((form) => [form.id, form])), partIds = new Set(document.parts.map((part) => part.id));
  const popups = new Set(allNodes(document).filter((node) => node.type === "popup").map((node) => node.id));
  const anchors = new Set(allNodes(document).filter((node) => node.type === "section" && node.props.anchor).map((node) => String(node.props.anchor)));
  const badLink = (link: PortalLinkTarget): string | null => {
    if (link.to === "page" && !pageIds.has(link.pageId)) return "goes to a page that isn't there";
    if (link.to === "page" && link.anchor && !anchors.has(link.anchor)) return `goes to a part named "${link.anchor}" that isn't there`;
    if (link.to === "anchor" && !anchors.has(link.anchor)) return `goes to a part named "${link.anchor}" that isn't there`;
    if (link.to === "popup" && !popups.has(link.nodeId)) return "opens a pop-up that isn't there";
    if (link.to === "start" && link.formId && formById.get(link.formId)?.purpose !== "SUBMISSION") return "starts a form that isn't there";
    return null;
  };
  const look = (nodes: PortalNode[], where: { pageId?: string; partId?: string }, signedIn: boolean | null) => {
    let behind = document.theme.colors.background;
    const visit = (node: PortalNode, background: string, dark: boolean) => {
      const at = { ...where, nodeId: node.id }, definition = blockDefinition(node.type)!, props = blockProps(node);
      const isDark = dark || !!node.style?.dark;
      const own = resolveColor(document.theme, node.style?.base?.background) ?? (node.style?.dark ? "#101624" : null);
      const painted = own ?? background;
      if (definition.access === "SIGNED_IN" && signedIn === false) out.push({ level: "stop", code: "SIGNED_IN_BLOCK", message: `"${definition.label}" shows a person's own data: put it on a page for signed-in people`, ...at });
      for (const link of linksOf(props)) { const wrong = badLink(link); if (wrong) out.push({ level: "stop", code: "BROKEN_LINK", message: `"${String(props.text ?? node.name ?? definition.label).slice(0, 60)}" ${wrong}`, ...at }); }
      if (known.assetIds) for (const id of [...assetsOf(props), ...assetsOf(node.style)]) if (!known.assetIds.has(id)) out.push({ level: "stop", code: "MISSING_FILE", message: `"${definition.label}" uses a picture or file that was deleted`, ...at });
      if (node.type === "button" && !props.link) out.push({ level: "stop", code: "NO_LINK", message: `The button "${props.text}" goes nowhere`, ...at });
      if (node.type === "image") {
        if (!props.assetId) out.push({ level: "stop", code: "NO_PICTURE", message: "A picture block has no picture", ...at });
        else if (!props.decorative && !props.alt.trim()) out.push({ level: "look", code: "NO_ALT", message: "A picture has no words for people who can't see it", ...at });
      }
      if (node.type === "gallery" && props.items.some((entry: { alt: string }) => !entry.alt.trim())) out.push({ level: "look", code: "NO_ALT", message: "A gallery picture has no words for people who can't see it", ...at });
      if (node.type === "video" && !props.url) out.push({ level: "stop", code: "NO_VIDEO", message: "A video block has no address", ...at });
      if (node.type === "part" && !partIds.has(props.partId)) out.push({ level: "stop", code: "MISSING_PART", message: "A shared part that was used here isn't there any more", ...at });
      if (node.type === "enquiryForm" && formById.get(props.formId)?.purpose !== "ENQUIRY") out.push({ level: "stop", code: "NO_FORM", message: "Choose which enquiry form to show here", ...at });
      if (node.type === "startForm" && props.formId && formById.get(props.formId)?.purpose !== "SUBMISSION") out.push({ level: "stop", code: "NO_FORM", message: "The start button uses a form that isn't there", ...at });
      if (props.programId && known.programIds && !known.programIds.has(props.programId)) out.push({ level: "stop", code: "NO_PROGRAMME", message: `"${definition.label}" shows a programme that isn't in the catalogue any more`, ...at });
      if (node.type === "countdown" && !props.until) out.push({ level: "stop", code: "NO_DAY", message: "A countdown has no day", ...at });
      const color = resolveColor(document.theme, node.style?.base?.color) ?? (["heading", "text", "list"].includes(node.type) ? (isDark ? "#ffffff" : document.theme.colors.text) : null);
      if (color && !node.style?.base?.backgroundImage && !node.style?.base?.gradient) {
        const ratio = contrast(color, painted), large = node.type === "heading" || (node.style?.base?.fontSize ?? 0) >= 24;
        if (ratio < (large ? 3 : 4.5)) out.push({ level: "look", code: "CONTRAST", message: `The words are hard to read on this background (${ratio.toFixed(1)} to 1; ${large ? 3 : 4.5} is needed)`, ...at });
      }
      const fixed = node.style?.phone?.width ?? node.style?.tablet?.width ?? node.style?.base?.width;
      if (typeof fixed === "number" && fixed > 340 && !node.style?.phone?.maxWidth && !node.style?.base?.maxWidth) out.push({ level: "look", code: "WIDE_ON_PHONE", message: `This is ${fixed} px wide, wider than a phone`, ...at });
      for (const child of node.children ?? []) visit(child, painted, isDark);
    };
    behind = document.theme.colors.background;
    for (const node of nodes) visit(node, behind, false);
  };
  for (const page of document.pages) {
    const signedIn = page.kind === "SIGNED_IN";
    look(page.sections, { pageId: page.id }, signedIn);
    if (!page.sections.length) out.push({ level: "look", code: "EMPTY_PAGE", message: `The page "${page.title}" is empty`, pageId: page.id });
    let first = 0; walkNodes(page.sections, (node) => { if (node.type === "heading" && node.props.level === "1") first += 1; });
    if (first > 1) out.push({ level: "look", code: "TWO_TITLES", message: `The page "${page.title}" has ${first} main titles; one is best`, pageId: page.id });
    if (page.kind === "PUBLIC" && !page.noindex && !page.description) out.push({ level: "look", code: "NO_DESCRIPTION", message: `The page "${page.title}" has no description for search engines`, pageId: page.id });
    if (known.assetIds && page.shareImageId && !known.assetIds.has(page.shareImageId)) out.push({ level: "stop", code: "MISSING_FILE", message: `The sharing picture of "${page.title}" was deleted`, pageId: page.id });
  }
  for (const part of document.parts) look([part.node], { partId: part.id }, null);
  // A shared part with a person's own data, used on a page for everyone.
  const partHasOwnData = (id: string, depth = 0): boolean => { const part = document.parts.find((entry) => entry.id === id); let has = false; if (part && depth < 8) walkNodes([part.node], (node) => { if (blockDefinition(node.type)?.access === "SIGNED_IN" || (node.type === "part" && partHasOwnData(String(node.props.partId), depth + 1))) has = true; }); return has; };
  for (const page of document.pages) if (page.kind !== "SIGNED_IN") walkNodes(page.sections, (node) => { if (node.type === "part" && partHasOwnData(String(node.props.partId))) out.push({ level: "stop", code: "SIGNED_IN_BLOCK", message: "This shared part shows a person's own data: use it on pages for signed-in people only", pageId: page.id, nodeId: node.id }); });
  for (const [name, id] of [["header", document.headerPartId], ["footer", document.footerPartId]] as const) if (id && !partIds.has(id)) out.push({ level: "stop", code: "MISSING_PART", message: `The ${name} isn't there any more; choose another one` });
  for (const items of Object.values(document.menus)) for (const item of items.flatMap((entry) => [entry, ...(entry.items ?? [])])) { const wrong = badLink(item.link); if (wrong) out.push({ level: "stop", code: "BROKEN_LINK", message: `The menu item "${item.label}" ${wrong}` }); }
  if (known.assetIds) for (const id of [document.site.logoId, document.site.faviconId, document.site.shareImageId, ...[document.theme.headingFont, document.theme.bodyFont].filter((font) => font.startsWith("asset:")).map((font) => font.slice(6))]) if (id && !known.assetIds.has(id)) out.push({ level: "stop", code: "MISSING_FILE", message: "A logo, icon, sharing picture or font of the portal was deleted" });
  // What signing in and sending something in needs.
  const main = document.forms.filter((form) => form.purpose === "SUBMISSION"), collects = main.length > 0 || !!pageWithBlock(document, "enquiryForm") || !!pageWithBlock(document, "signIn");
  if (main.length) {
    if (!pageOfKind(document, "SIGN_IN") || !pageWithBlock(document, "signIn")) out.push({ level: "stop", code: "NO_SIGN_IN", message: "There is no sign-in page with a sign-in block" });
    for (const [type, name] of [["submissionForm", "form"], ["mySubmissions", "overview of what somebody sent in"], ["submissionStatus", "status"], ["journey", "form, documents and payment"]] as const) {
      const page = pageWithBlock(document, type);
      if (!page && type === "journey") continue;
      if (!page) out.push({ level: "stop", code: "NO_PAGE", message: `No page shows the ${name}` });
      else if (type !== "mySubmissions" && page.param !== "submission") out.push({ level: "stop", code: "NO_PARAM", message: `The page "${page.title}" shows the ${name}: set it to "one application or request"`, pageId: page.id });
    }
  }
  if (known.interviews && !pageWithBlock(document, "journey") && !pageWithBlock(document, "interview")) out.push({ level: "look", code: "NO_INTERVIEW", message: "Interviews can be booked, but no page shows them: add the block \"Interview\" to the page for one application or request" });
  if (collects) {
    const page = document.pages.find((entry) => entry.id === document.site.privacyPageId);
    if (!page && !document.site.privacyUrl) out.push({ level: "stop", code: "NO_PRIVACY", message: "The portal asks for personal details: choose its privacy page" });
    else if (page && JSON.stringify(page.sections).includes(STARTER_PRIVACY)) out.push({ level: "stop", code: "PRIVACY_NOT_WRITTEN", message: "The privacy page still has the start text; write your own", pageId: page.id });
  }
  for (const form of document.forms) {
    const fields = allFields(form), targets = new Set(fields.map((field) => field.mapTo));
    if (!fields.length) out.push({ level: "stop", code: "EMPTY_FORM", message: `The form "${form.name}" has no questions`, formId: form.id });
    else if (form.purpose === "ENQUIRY" && !targets.has("lead.email") && !targets.has("lead.phone")) out.push({ level: "stop", code: "NO_CONTACT", message: `The form "${form.name}" needs an email or phone question that goes to the lead`, formId: form.id });
    const keys = new Set(fields.map((field) => field.key));
    for (const entry of [...form.steps, ...fields]) for (const rule of entry.showIf?.rules ?? []) if (!keys.has(rule.field)) out.push({ level: "stop", code: "BROKEN_RULE", message: `"${"title" in entry ? entry.title : entry.label}" depends on a question that isn't there`, formId: form.id });
  }
  const noCode = known.enquiryCode ? enquiryCodeProblem(document, known.enquiryCode.check, known.enquiryCode.ready) : null;
  if (noCode) out.push({ level: "stop", code: "NO_CODE", ...noCode });
  // Steps that wait: for something that is there, that can happen before sending in, and never for each other.
  const feeById = known.fees ? new Map(known.fees.map((fee) => [fee.id, fee])) : null;
  for (const form of document.forms) {
    const circle = stepsInCircle(form), stepIds = new Set(form.steps.map((step) => step.id));
    for (const step of form.steps) {
      const { feeIds = [], steps = [] } = step.opens ?? {}, stop = (code: string, message: string) => out.push({ level: "stop", code, message: `The step "${step.title}" ${message}`, formId: form.id });
      if (form.purpose === "ENQUIRY" && (feeIds.length || steps.length)) { stop("WAITS_ENQUIRY", "can't wait for something: this form is filled in without signing in"); continue; }
      if (steps.some((id) => !stepIds.has(id))) stop("WAITS_STEP", "waits for a step that isn't there any more");
      if (circle.has(step.id)) stop("WAITS_CIRCLE", steps.includes(step.id) ? "waits for itself, so it would never open" : "waits for a step that waits for it, so neither would ever open");
      if (feeById) for (const id of feeIds) {
        const fee = feeById.get(id);
        if (!fee) stop("WAITS_FEE", "waits for a fee that isn't there any more, or is switched off");
        else if (fee.dueWhen === "AFTER_SUBMIT" || fee.dueWhen === "AT_STAGE") stop("WAITS_FEE_LATE", `waits for "${fee.name}", which is only due after sending in`);
      }
    }
  }
  const theme = document.theme.colors;
  for (const [front, back, name] of [["text", "background", "Text on the background"], ["muted", "background", "Quiet text on the background"], ["text", "surface", "Text on the second background"], ["onPrimary", "primary", "Words on the main colour"], ["onAccent", "accent", "Words on the second colour"]] as const) {
    const ratio = contrast(theme[front], theme[back]);
    if (ratio < 4.5) out.push({ level: "look", code: "CONTRAST", message: `${name} is hard to read (${ratio.toFixed(1)} to 1; 4.5 is needed)` });
  }
  for (const problem of cleanPortalCss(document.site.css).problems) out.push({ level: "look", code: "CSS", message: `Your own CSS: ${problem}` });
  for (const language of document.languages.others) {
    const all = translatableTexts(document), missing = all.filter((entry) => !document.translations[language]?.[entry.key]?.trim()).length;
    if (missing) out.push({ level: "look", code: "NOT_TRANSLATED", message: `${languageLabel(language)}: ${missing} of ${all.length} texts aren't translated yet` });
  }
  return out.sort((first, second) => (first.level === second.level ? 0 : first.level === "stop" ? -1 : 1));
}

export type TranslatableText = { key: string; text: string; where: string };
const NODE_WORDS = ["text", "title", "html", "alt", "caption", "done", "applyText", "startText", "emptyText", "placeholder", "place", "address", "label"];
const ITEM_WORDS = ["text", "title", "quote", "role", "value", "label", "alt", "caption"];

/** Where the list of wording puts the portal's own buttons and messages. */
export const UI_WORDS_PLACE = "Buttons and messages", SAID_WORDS_PLACE = "What the portal says";
/** Every wording a visitor reads, with the key its translation is kept under. */
export function translatableTexts(document: PortalDocument, privacy?: { consentText?: string | null; marketingText?: string | null; guardianText?: string | null }, stageWords?: Record<string, { label: string; text?: string; hidden?: boolean }>, interviewText?: string, shownFields?: ReadonlyArray<{ label?: string }>): TranslatableText[] {
  const out: TranslatableText[] = [];
  const add = (key: string, value: unknown, where: string) => { if (typeof value === "string" && value.trim()) out.push({ key, text: value, where }); };
  add("site.title", document.site.title, "Portal"); add("site.description", document.site.description, "Portal");
  const nodes = (list: PortalNode[], where: string) => walkNodes(list, (node) => {
    const props = blockProps(node);
    for (const name of NODE_WORDS) add(`${node.id}.${name}`, props[name], where);
    if (Array.isArray(props.items)) for (const entry of props.items) for (const name of ITEM_WORDS) add(`${node.id}.items.${entry.id}.${name}`, entry[name], where);
    if (Array.isArray(props.rows)) for (const row of props.rows) row.cells.forEach((cell: string, at: number) => add(`${node.id}.rows.${row.id}.${at}`, cell, where));
  });
  for (const page of document.pages) { add(`page:${page.id}.title`, page.title, page.title); add(`page:${page.id}.description`, page.description, page.title); nodes(page.sections, page.title); }
  for (const part of document.parts) nodes([part.node], part.name);
  for (const item of Object.values(document.menus).flat()) { add(`menu:${item.id}.label`, item.label, "Menu"); for (const inner of item.items ?? []) add(`menu:${inner.id}.label`, inner.label, "Menu"); }
  for (const form of document.forms) {
    for (const name of ["submitLabel", "successTitle", "successText", "declaration"] as const) add(`form:${form.id}.${name}`, form[name], form.name);
    for (const step of form.steps) {
      add(`step:${step.id}.title`, step.title, form.name); add(`step:${step.id}.description`, step.description, form.name);
      for (const field of step.fields.flatMap((entry) => entry.type === "repeat" ? [entry, ...entry.fields] : [entry])) {
        for (const name of ["label", "help", "placeholder"] as const) add(`field:${field.id}.${name}`, field[name], form.name);
        if ("itemLabel" in field) add(`field:${field.id}.itemLabel`, field.itemLabel, form.name);
        for (const option of field.options ?? []) add(`option:${field.id}.${option.value}`, option.label, form.name);
      }
    }
  }
  for (const name of ["consentText", "marketingText", "guardianText"] as const) add(`settings.${name}`, privacy?.[name], "Settings");
  add("settings.interviewText", interviewText, "Settings");
  const said = new Set<string>(SAID_WORDS);
  for (const stage of Object.values(stageWords ?? {})) for (const words of [stage.label, stage.text]) if (words && !stage.hidden && !said.has(words)) { said.add(words); add(saidKey(words), words, "Settings"); }
  for (const { label } of shownFields ?? []) if (label && !said.has(label)) { said.add(label); add(saidKey(label), label, "Settings"); }
  for (const [key, text] of Object.entries(UI_WORDS)) add(`ui.${key}`, text, UI_WORDS_PLACE);
  for (const text of SAID_WORDS) add(saidKey(text), text, SAID_WORDS_PLACE);
  return out;
}
