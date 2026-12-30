import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BLOCKS, blockProps, makeNode, nodeSchema } from "@/lib/portals/blocks";
import { documentSchema, parseDocument, walkNodes, type PortalDocument } from "@/lib/portals/document";
import { addPage, changeNode, changePage, findNode, removeNode, shareNode } from "@/lib/portals/edit";
import { starterDocument } from "@/lib/portals/starters";
import { createAutosave, PAUSE_MS, RETRY_MS } from "@/components/portals/builder/autosave";
import { BLOCK_ICONS } from "@/components/portals/builder/block-icon";
import { blockChanges, blockWords, portalDiff, questionWords } from "@/lib/portals/diff";
import { axisOf, clipped, dropAt, gapAt, layerSpot, placeOf, scrollStep, type DropTarget } from "@/components/portals/builder/drop";
import { issuesByNode, placeOfIssue } from "@/components/portals/builder/issues";
import { clearScreen, isHiddenOn, lookOf, screensWithOwnLook, setLook, setSide, setWhole, sideOf } from "@/components/portals/builder/look";
import { addBlock, insertAt, moveTo, neighbour, nodeHint, nodeLabel, stepNode } from "@/components/portals/builder/placing";
import { changeField, copyForm, findField, insertField, keptOptions, keyFor, keysOf, moveField, newField, newForm, newStep, readChoices, removeField, stepField, targetsFor } from "@/components/portals/builder/forms-edit";
import { checkProp, newEntry, propFields } from "@/components/portals/builder/prop-fields";
import { createBuilderStore, GROUP_MS, HISTORY, isDirty, keepSame, reduce, stableDocument, startState, trailOf } from "@/components/portals/builder/store";
import { blockAsText, blockFromText } from "@/components/portals/builder/use-actions";
import { logWords } from "@/components/portals/page/log-words";
import { readDays, stageNames, wordsOfStage, writeStage } from "@/components/portals/page/stage-words";
import { formSchema } from "@/lib/portals/forms";
import { languageLabel, languageName } from "@/lib/portals/text";
import { PORTAL_PACKS } from "@/lib/portals/packs";
import { defaultPortalSettings, portalSettingsSchema } from "@/lib/portals/settings";

const start = () => starterDocument({ packKey: "request", name: "Test portal" });
/** A heading on the first page. */
const heading = (document: PortalDocument) => {
  let id = "";
  walkNodes(document.pages.find((page) => page.path === "")!.sections, (node) => { if (!id && node.type === "heading") id = node.id; });
  return id;
};
const write = (document: PortalDocument, id: string, text: string) => changeNode(document, id, (node) => ({ ...node, props: { ...node.props, text } }));

describe("the builder's history", () => {
  it("goes back and forward, and typing in one field is one step", () => {
    const document = start(), id = heading(document);
    let state = startState(document, 4);
    state = reduce(state, { type: "select", id });
    for (const [at, text] of ["A", "Ab", "Abc"].entries()) state = reduce(state, { type: "change", document: write(state.document, id, text), group: `${id}.text`, at: 1000 + at * 200 });
    expect(state.past).toHaveLength(1);
    state = reduce(state, { type: "change", document: write(state.document, id, "Later"), group: `${id}.text`, at: 1400 + GROUP_MS });
    expect(state.past).toHaveLength(2);
    state = reduce(state, { type: "undo" });
    expect(findNode(state.document, id)?.node.props.text).toBe("Abc");
    state = reduce(state, { type: "undo" });
    expect(state.document).toBe(document);
    expect(isDirty(state)).toBe(false);
    expect(reduce(state, { type: "undo" })).toBe(state);
    state = reduce(reduce(state, { type: "redo" }), { type: "redo" });
    expect(findNode(state.document, id)?.node.props.text).toBe("Later");
    state = reduce(state, { type: "undo" });
    state = reduce(state, { type: "change", document: write(state.document, id, "Other") });
    expect(state.future).toHaveLength(0);
  });

  it("keeps a limited history and never selects what is gone", () => {
    const document = start(), id = heading(document);
    let state = reduce(startState(document, 1), { type: "select", id });
    for (let at = 0; at < HISTORY + 20; at += 1) state = reduce(state, { type: "change", document: write(state.document, id, `Text ${at}`) });
    expect(state.past).toHaveLength(HISTORY);
    state = reduce(state, { type: "change", document: removeNode(state.document, id) });
    expect(state.selectedId).toBeNull();
    state = reduce(state, { type: "undo" });
    expect(state.selectedId).toBe(id);
    const added = addPage(state.document, { title: "New" });
    state = reduce(state, { type: "change", document: added.document, place: { pageId: added.id } });
    expect(state.place.pageId).toBe(added.id);
    state = reduce(state, { type: "undo" });
    expect(state.document.pages.some((page) => page.id === state.place.pageId)).toBe(true);
  });

  it("takes over what the server kept, but never over newer typing", () => {
    const document = start(), id = heading(document), store = createBuilderStore(startState(document, 1));
    store.dispatch({ type: "change", document: write(document, id, "Mine") });
    const sent = store.get().document;
    store.dispatch({ type: "saved", sent, document: structuredClone(sent), revision: 2 });
    expect(store.get().document).toBe(sent);
    expect(isDirty(store.get())).toBe(false);
    store.dispatch({ type: "change", document: write(sent, id, "Cleaned") });
    const next = store.get().document;
    store.dispatch({ type: "saved", sent: next, document: write(structuredClone(next), id, "Clean"), revision: 3 });
    expect(findNode(store.get().document, id)?.node.props.text).toBe("Clean");
    expect(isDirty(store.get())).toBe(false);
    const during = store.get().document;
    store.dispatch({ type: "change", document: write(during, id, "Typed while saving") });
    store.dispatch({ type: "saved", sent: during, document: write(during, id, "Server"), revision: 4 });
    expect(findNode(store.get().document, id)?.node.props.text).toBe("Typed while saving");
    expect(isDirty(store.get())).toBe(true);
    expect(store.get().revision).toBe(4);
  });

  it("shares what didn't change", () => {
    const document = start(), id = heading(document), shared = keepSame(document, write(structuredClone(document), id, "X"));
    expect(shared).not.toBe(document);
    expect(shared.theme).toBe(document.theme);
    expect(shared.pages.filter((page, at) => page !== document.pages[at])).toHaveLength(1);
    expect(stableDocument(document, write(document, id, "X"))).toBe(document);
    const renamed = changePage(document, document.pages[0].id, { title: "Other" });
    expect(stableDocument(document, renamed)).toBe(renamed);
    expect(trailOf(document, id).size).toBeGreaterThan(1);
  });
});

describe("adding and moving blocks", () => {
  const empty = () => { const added = addPage(start(), { title: "Empty" }); return { document: added.document, open: { pageId: added.id } }; };
  const done = (placed: ReturnType<typeof addBlock>) => { if ("reason" in placed) throw new Error(placed.reason); return placed; };

  it("puts a block into the selected box, after a selected block, or into a new section", () => {
    const { document, open } = empty();
    const first = done(addBlock(document, "heading", open, null)), page = first.document.pages.find((entry) => entry.id === open.pageId)!;
    expect(page.sections[0].type).toBe("section");
    expect(page.sections[0].children?.map((node) => node.id)).toEqual([first.id]);
    const second = done(addBlock(first.document, "text", open, first.id));
    expect(findNode(second.document, second.id)?.index).toBe(1);
    const box = done(addBlock(second.document, "box", open, page.sections[0].id));
    const inside = done(addBlock(box.document, "button", open, box.id));
    expect(findNode(inside.document, inside.id)?.parent?.id).toBe(box.id);
    const section = done(addBlock(inside.document, "section", open, inside.id));
    expect(findNode(section.document, section.id)).toMatchObject({ parent: null, index: 1 });
    expect(documentSchema.safeParse(section.document).success).toBe(true);
    expect(addBlock(document, "panel", open, null)).toHaveProperty("reason");
  });

  it("moves with the keyboard, out of a box at its end too", () => {
    const { document, open } = empty();
    const made = done(insertAt(document, makeNode({ type: "section", children: [{ type: "heading" }, { type: "box", children: [{ type: "text" }] }] }), { pageId: open.pageId, index: 0 }));
    const section = findNode(made.document, made.id)!.node, [title, box] = section.children!, text = box.children![0];
    expect(findNode(stepNode(made.document, title.id, 1), title.id)?.index).toBe(1);
    expect(stepNode(made.document, title.id, -1)).toBe(made.document);
    expect(findNode(stepNode(made.document, text.id, 1), text.id)).toMatchObject({ parent: { id: section.id }, index: 2 });
    expect(neighbour(made.document, open, title.id, "ArrowDown")).toBe(box.id);
    expect(neighbour(made.document, open, box.id, "ArrowRight")).toBe(text.id);
    expect(neighbour(made.document, open, text.id, "ArrowUp")).toBe(box.id);
    expect(neighbour(made.document, open, null, "ArrowDown")).toBe(section.id);
    expect(nodeLabel({ ...title, name: "Big title" })).toBe("Big title");
    expect(nodeHint({ ...text, props: { html: "<p>Hello&nbsp;<strong>you</strong></p>" } })).toBe("Hello you");
  });
});

describe("where a dragged block lands", () => {
  const box = (left: number, top: number, width: number, height: number) => ({ left, top, width, height });
  const list: DropTarget = { id: "list", box: box(0, 0, 300, 300), axis: "y", takes: true, children: [{ id: "a", box: box(10, 10, 280, 80) }, { id: "b", box: box(10, 110, 280, 80) }] };

  it("finds the nearest gap under or beside", () => {
    expect(gapAt({ x: 50, y: 20 }, list).index).toBe(0);
    expect(gapAt({ x: 50, y: 95 }, list)).toMatchObject({ index: 1, line: { left: 10, width: 280 } });
    expect(gapAt({ x: 50, y: 290 }, list).index).toBe(2);
    const row = { ...list, children: [{ id: "a", box: box(0, 0, 100, 50) }, { id: "b", box: box(120, 0, 100, 50) }, { id: "c", box: box(0, 70, 100, 50) }] };
    expect(axisOf(row.children.map((child) => child.box), "y")).toBe("x");
    expect(gapAt({ x: 130, y: 20 }, row)).toMatchObject({ index: 1, line: { left: 108.5, height: 50 } });
    expect(gapAt({ x: 90, y: 90 }, row).index).toBe(3);
    expect(gapAt({ x: 5, y: 5 }, { ...list, children: [] })).toMatchObject({ index: 0, line: { inside: true } });
  });

  it("goes beside a box near its rim, and past one that can't hold it", () => {
    const inner: DropTarget = { id: "b", box: box(10, 110, 280, 80), axis: "y", takes: true, children: [] };
    expect(dropAt({ x: 100, y: 150 }, [inner, list])?.parentId).toBe("b");
    expect(dropAt({ x: 100, y: 113 }, [inner, list])).toMatchObject({ parentId: "list", index: 1 });
    expect(dropAt({ x: 100, y: 150 }, [{ ...inner, takes: false }, list])?.parentId).toBe("list");
    expect(dropAt({ x: 100, y: 150 }, [{ ...inner, takes: false }])).toBeNull();
    expect(placeOf({ parentId: null, index: 2, line: box(0, 0, 1, 1) }, "page")).toEqual({ pageId: "page", index: 2 });
    expect(placeOf({ parentId: null, index: 2, line: box(0, 0, 1, 1) }, null)).toBeNull();
  });

  it("scrolls near the top and bottom only", () => {
    expect(scrollStep(5, box(0, 0, 100, 500))).toBeLessThan(0);
    expect(scrollStep(250, box(0, 0, 100, 500))).toBe(0);
    expect(scrollStep(495, box(0, 0, 100, 500))).toBeGreaterThan(0);
  });
});

describe("the look on three screens", () => {
  it("shows what counts on a screen and where it comes from", () => {
    let style = setLook(undefined, "base", "fontSize", 40);
    expect(lookOf(style, "phone", "fontSize")).toEqual({ value: 40, from: "base", own: false });
    style = setLook(style, "phone", "fontSize", 24);
    expect(lookOf(style, "phone", "fontSize")).toEqual({ value: 24, from: "phone", own: true });
    expect(lookOf(style, "tablet", "fontSize").value).toBe(40);
    style = setSide(style, "base", "padding", ["top", "bottom"], 64);
    style = setSide(style, "tablet", "padding", ["top"], 20);
    expect(sideOf(style, "phone", "padding", "top")).toEqual({ value: 20, from: "tablet", own: false });
    expect(sideOf(style, "phone", "padding", "bottom").value).toBe(64);
    expect(screensWithOwnLook(style)).toEqual(["base", "tablet", "phone"]);
    expect(screensWithOwnLook(clearScreen(style, "tablet"))).toEqual(["base", "phone"]);
    style = setLook(style, "base", "hidden", true);
    expect(isHiddenOn(setLook(style, "phone", "hidden", false), "phone")).toBe(false);
    expect(isHiddenOn(style, "phone")).toBe(true);
  });

  it("leaves nothing empty behind", () => {
    expect(setLook(setLook(undefined, "phone", "gap", 4), "phone", "gap", undefined)).toBeUndefined();
    expect(setSide(setSide(undefined, "base", "margin", ["left"], 4), "base", "margin", ["left"], undefined)).toBeUndefined();
    expect(setWhole(setWhole(undefined, "hover", { lift: true }), "hover", { lift: undefined })).toBeUndefined();
  });
});

describe("the settings of each block", () => {
  it("has a control for every setting, each with a name", () => {
    for (const block of BLOCKS) {
      const fields = propFields(block.type);
      expect(fields.map((field) => field.key), block.type).toEqual(Object.keys(block.props.shape));
      for (const field of fields.flatMap((entry) => entry.kind === "items" ? [entry, ...entry.fields] : [entry])) expect(field.label, `${block.type}.${field.key}`).toMatch(/^[A-Z]/);
      for (const field of fields) if (field.kind === "choice") expect(field.choices.length).toBeGreaterThan(1);
    }
  });

  it("starts new entries that can be kept, and refuses what can't", () => {
    for (const type of ["list", "testimonials", "stats", "socialLinks"]) {
      const items = propFields(type).find((field) => field.key === "items");
      if (items?.kind !== "items") throw new Error(type);
      const node = makeNode(type), entry = newEntry(items.fields, "new-1");
      expect(nodeSchema.safeParse({ ...node, props: { ...node.props, items: [...(blockProps(node).items as unknown[]), entry] } }).success, type).toBe(true);
    }
    const gallery = propFields("gallery").find((field) => field.key === "items");
    expect(gallery?.kind === "items" && newEntry(gallery.fields, "a")).toBeNull();
    const url = propFields("video").find((field) => field.key === "url")!;
    expect(checkProp(url, "https://example.com/film")).toMatch(/YouTube/);
    expect(checkProp(url, undefined)).toBeNull();
    expect(propFields("spacer")[0]).toMatchObject({ kind: "number", min: 0, max: 400 });
    expect(propFields("stats")[0]).toMatchObject({ kind: "items", min: 1, max: 12 });
  });
});

describe("what changes between two versions", () => {
  it("is nothing for the same version, also as a copy", () => {
    const document = start();
    expect(portalDiff(document, document).same).toBe(true);
    expect(portalDiff(document, structuredClone(document)).same).toBe(true);
    expect(portalDiff(null, document)).toMatchObject({ same: false, theme: false });
    expect(portalDiff(null, document).pages.every((page) => page.state === "added")).toBe(true);
  });

  it("counts blocks, pages, questions and the rest", () => {
    const document = start(), id = heading(document), page = document.pages.find((entry) => entry.path === "")!;
    let next = addPage(write(document, id, "New words"), { title: "Extra" }).document;
    const gone = next.pages.find((entry) => entry.path !== "" && entry.title !== "Extra")!;
    next = {
      ...next, pages: next.pages.filter((entry) => entry.id !== gone.id), theme: { ...next.theme, radius: 3 }, site: { ...next.site, css: ".x{color:red}" }, translations: { hi: { "site.title": "x" } },
      forms: next.forms.map((form, at) => at ? form : { ...form, steps: form.steps.map((step, stepAt) => stepAt ? step : { ...step, fields: step.fields.slice(1).map((field, fieldAt) => fieldAt ? field : { ...field, label: "Changed" }) }) }),
    };
    const diff = portalDiff(document, next);
    expect(diff.pages.find((entry) => entry.id === page.id)).toMatchObject({ state: "changed", settings: false, blocks: { added: 0, changed: 1, removed: 0, moved: 0 } });
    expect(diff.pages.map((entry) => entry.state).sort()).toEqual(["added", "changed", "removed"]);
    expect(diff).toMatchObject({ order: false, theme: true, css: true, site: false, menus: false, languages: false, translations: 1, same: false });
    expect(diff.forms).toEqual([expect.objectContaining({ state: "changed", settings: false, questions: { added: 0, changed: 1, removed: 1 } })]);
    expect(questionWords(diff.forms[0])).toBe("1 question changed, 1 removed");
    expect(blockWords({ added: 2, changed: 1, removed: 0, moved: 0 }, true)).toBe("2 blocks added, 1 changed, page settings");
  });

  it("sees moves inside a box and into another one", () => {
    const [a, b, c] = ["heading", "text", "button"].map((type) => makeNode(type)), box = makeNode({ type: "box", children: [] });
    expect(blockChanges([a, b, c], [b, a, c])).toEqual({ added: 0, changed: 0, removed: 0, moved: 1 });
    expect(blockChanges([a, b, box], [a, { ...box, children: [b] }])).toEqual({ added: 0, changed: 0, removed: 0, moved: 1 });
    expect(blockChanges([a, b], [a, c, b])).toEqual({ added: 1, changed: 0, removed: 0, moved: 0 });
  });
});

describe("where the server found a problem", () => {
  it("points at the page, block or question", () => {
    const document = start(), id = heading(document);
    const broken = changeNode(document, id, (node) => ({ ...node, props: { ...node.props, level: "9" } }));
    const checked = parseDocument(broken);
    if (checked.ok) throw new Error("should not be allowed");
    expect(placeOfIssue(broken, checked.issues[0].path)).toMatchObject({ nodeId: id });
    expect(issuesByNode(broken, checked.issues).get(id)?.[0]).toMatch(/^Heading:/);
    expect(placeOfIssue(document, "pages.0.path")).toEqual({ pageId: document.pages[0].id });
    expect(placeOfIssue(document, "forms.0.steps.0.fields.1.label")).toEqual({ formId: document.forms[0].id, fieldId: document.forms[0].steps[0].fields[1].id });
    expect(placeOfIssue(document, "theme.colors.text")).toEqual({ area: "theme" });
    expect(placeOfIssue(document, "pages.99.path")).toEqual({});
  });
});

describe("saving by itself", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const setUp = () => {
    const document = start(), id = heading(document), store = createBuilderStore(startState(document, 4));
    const save = vi.fn(async (input: { document: PortalDocument; baseRevision: number; force?: boolean }) => ({ revision: input.baseRevision + 1, updatedAt: "2026-12-30T10:00:00.000Z", document: input.document }));
    const load = vi.fn(async () => ({ draft: write(document, id, "Theirs"), draftRevision: 9, draftUpdatedAt: "2026-12-30T11:00:00.000Z" }));
    const autosave = createAutosave(store, { save, load }, "2026-12-30T09:00:00.000Z"), stop = autosave.start();
    return { document, id, store, save, load, autosave, stop, type: (text: string) => store.dispatch({ type: "change", document: write(store.get().document, id, text) }), textNow: () => findNode(store.get().document, id)?.node.props.text };
  };
  const refuse = (status: number | undefined, body: Record<string, unknown> = {}) => Object.assign(new Error("No"), { status, body });

  it("waits for a pause, then sends once with the revision it knows", async () => {
    const { type, save, autosave, store } = setUp();
    type("A"); await vi.advanceTimersByTimeAsync(PAUSE_MS - 100); type("Ab");
    await vi.advanceTimersByTimeAsync(PAUSE_MS - 100);
    expect(save).not.toHaveBeenCalled();
    expect(autosave.get().state.kind).toBe("waiting");
    await vi.advanceTimersByTimeAsync(200);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].baseRevision).toBe(4);
    expect(autosave.get().state).toEqual({ kind: "saved", at: "2026-12-30T10:00:00.000Z" });
    expect(isDirty(store.get())).toBe(false);
  });

  it("sends what was typed during a save with the next one, on the new revision", async () => {
    const { type, save, autosave, document, textNow } = setUp();
    let finish: (() => void) | undefined;
    save.mockImplementationOnce((input) => new Promise((resolve) => { finish = () => resolve({ revision: 5, updatedAt: "2026-12-30T10:00:00.000Z", document: input.document }); }));
    type("First"); await vi.advanceTimersByTimeAsync(PAUSE_MS);
    type("Second"); await vi.advanceTimersByTimeAsync(PAUSE_MS * 2);
    expect(save).toHaveBeenCalledTimes(1);
    finish!(); await vi.advanceTimersByTimeAsync(PAUSE_MS);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1][0].baseRevision).toBe(5);
    expect(textNow()).toBe("Second");
    expect(autosave.get().state.kind).toBe("saved");
    expect(document).toBeTruthy();
  });

  it("stops when somebody else changed it, until one of the two is chosen", async () => {
    const { type, save, autosave, textNow, store } = setUp(), changed = refuse(409, { code: "DRAFT_CHANGED", by: "Sample person", at: "2026-12-30T09:30:00.000Z", revision: 8 });
    save.mockRejectedValueOnce(changed);
    type("Mine"); await vi.advanceTimersByTimeAsync(PAUSE_MS);
    expect(autosave.get()).toMatchObject({ state: { kind: "conflict" }, conflict: { by: "Sample person", revision: 8 } });
    type("Mine again"); await vi.advanceTimersByTimeAsync(60_000);
    expect(save).toHaveBeenCalledTimes(1);
    expect(await autosave.saveNow()).toBe(false);
    await autosave.settle("mine");
    expect(save.mock.calls[1][0].force).toBe(true);
    expect(textNow()).toBe("Mine again");
    expect(autosave.get()).toMatchObject({ state: { kind: "saved" }, conflict: null });
    save.mockRejectedValueOnce(changed);
    type("Once more"); await vi.advanceTimersByTimeAsync(PAUSE_MS);
    await autosave.settle("theirs");
    expect(textNow()).toBe("Theirs");
    expect(store.get().revision).toBe(9);
    expect(isDirty(store.get())).toBe(false);
    type("After"); await vi.advanceTimersByTimeAsync(PAUSE_MS);
    expect(save.mock.calls.at(-1)![0]).toMatchObject({ baseRevision: 9 });
  });

  it("tries again after a dropped connection, not after a refusal, and shows what the server found", async () => {
    const { type, save, autosave } = setUp();
    save.mockRejectedValueOnce(refuse(undefined)).mockRejectedValueOnce(refuse(503));
    type("A"); await vi.advanceTimersByTimeAsync(PAUSE_MS);
    expect(autosave.get().state.kind).toBe("failed");
    await vi.advanceTimersByTimeAsync(RETRY_MS[0]); await vi.advanceTimersByTimeAsync(RETRY_MS[1]);
    expect(save).toHaveBeenCalledTimes(3);
    expect(autosave.get().state.kind).toBe("saved");
    save.mockRejectedValueOnce(refuse(413));
    type("B"); await vi.advanceTimersByTimeAsync(120_000);
    expect(save).toHaveBeenCalledTimes(4);
    save.mockRejectedValueOnce(refuse(422, { issues: [{ path: "pages.0.sections.0.props", message: "Too long" }] }));
    type("C"); await vi.advanceTimersByTimeAsync(120_000);
    expect(autosave.get()).toMatchObject({ state: { kind: "invalid" }, issues: [{ message: "Too long" }] });
    type("D"); await vi.advanceTimersByTimeAsync(PAUSE_MS);
    expect(autosave.get()).toMatchObject({ state: { kind: "saved" }, issues: [] });
  });

  it("keeps a document that breaks a rule here, and saves at once when asked", async () => {
    const { type, save, autosave, store, document } = setUp();
    store.dispatch({ type: "change", document: { ...store.get().document, pages: store.get().document.pages.map((page, at) => at ? page : { ...page, title: "" }) } });
    await vi.advanceTimersByTimeAsync(PAUSE_MS);
    expect(save).not.toHaveBeenCalled();
    expect(autosave.get().issues[0]?.path).toBe("pages.0.title");
    store.dispatch({ type: "undo" });
    expect(store.get().document).toBe(document);
    expect(autosave.get()).toMatchObject({ state: { kind: "saved" }, issues: [] });
    type("Now");
    expect(await autosave.saveNow()).toBe(true);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("sends nothing any more once the builder is left", async () => {
    const { type, save, stop } = setUp();
    type("A"); stop(); await vi.advanceTimersByTimeAsync(PAUSE_MS * 3);
    expect(save).not.toHaveBeenCalled();
  });
});

describe("the list of blocks", () => {
  it("has an icon of its own for every block", () => { for (const block of BLOCKS) expect(BLOCK_ICONS[block.icon], block.type).toBeTruthy(); });
});

describe("moving blocks", () => {
  it("never puts a block or a shared part into itself", () => {
    const document = start(), section = document.pages[0].sections.find((node) => node.children?.length)!, inner = section.children![0];
    expect(moveTo(document, section.id, { parentId: section.id, index: 0 })).toHaveProperty("reason");
    if (inner.children) expect(moveTo(document, section.id, { parentId: inner.id, index: 0 })).toHaveProperty("reason");
    const shared = shareNode(document, section.id, "Shared")!, root = shared.document.parts.find((part) => part.id === shared.partId)!.node;
    expect(insertAt(shared.document, makeNode({ type: "part", props: { partId: shared.partId } }), { parentId: root.id, index: 0 })).toHaveProperty("reason");
    expect(moveTo(shared.document, root.id, { pageId: document.pages[0].id, index: 0 })).toHaveProperty("reason");
  });
  it("gives a block that lands on the page itself a section", () => {
    const document = start(), id = heading(document), page = document.pages.find((entry) => entry.path === "")!, moved = moveTo(document, id, { pageId: page.id, index: 0 });
    if ("reason" in moved) throw new Error(moved.reason);
    expect(moved.document.pages.find((entry) => entry.id === page.id)!.sections[0]).toMatchObject({ type: "section", children: [{ id }] });
    expect(parseDocument(moved.document).ok).toBe(true);
  });
  it("reads the place on a row of the layers and cuts a line to what is seen", () => {
    const box = { left: 0, top: 100, width: 200, height: 20 };
    expect([102, 110, 118].map((y) => layerSpot({ x: 5, y }, box, true))).toEqual(["before", "inside", "after"]);
    expect([102, 118].map((y) => layerSpot({ x: 5, y }, box, false))).toEqual(["before", "after"]);
    expect(clipped({ left: -20, top: 110, width: 100, height: 2 }, box)).toEqual({ left: 0, top: 110, width: 80, height: 2 });
    expect(clipped({ left: 0, top: 10, width: 100, height: 2 }, box)).toBeNull();
  });
  it("takes a copied block from the clipboard and nothing else", () => {
    const node = makeNode("heading");
    expect(blockFromText(blockAsText(node))).toEqual(node);
    for (const text of ["", "hello", JSON.stringify(node), blockAsText({ ...node, props: { nothing: true } } as never).replace('"heading"', '"nope"')]) expect(blockFromText(text)).toBeNull();
  });
});

describe("the form builder", () => {
  const form = () => { const made = newForm("SUBMISSION", "Test form"); return { ...made, steps: [...made.steps, newStep("More")] }; };
  it("adds every kind of question in a form that can be saved", () => {
    let made = form();
    for (const type of ["text", "select", "file", "repeat", "consent", "heading", "date"] as const) made = insertField(made, newField(type, keysOf(made)), { stepId: made.steps[1].id, index: 0 });
    expect(new Set(keysOf(made)).size).toBe(keysOf(made).length);
    expect(formSchema.safeParse(made).error?.issues ?? []).toEqual([]);
    expect(formSchema.safeParse(copyForm(made)).success).toBe(true);
    expect(copyForm(made).steps[0].fields[0].id).not.toBe(made.steps[0].fields[0].id);
  });
  it("moves questions within a step and on to the next", () => {
    const made = form(), [one, two] = made.steps[0].fields, last = made.steps[0].fields.at(-1)!;
    expect(stepField(made, one.id, 1).steps[0].fields.slice(0, 2).map((field) => field.id)).toEqual([two.id, one.id]);
    expect(stepField(made, one.id, -1)).toBe(made);
    expect(findField(stepField(made, last.id, 1), last.id)).toMatchObject({ stepId: made.steps[1].id, index: 0 });
    expect(findField(moveField(made, two.id, { stepId: made.steps[1].id, index: 0 }), two.id)?.stepId).toBe(made.steps[1].id);
    expect(findField(removeField(made, two.id), two.id)).toBeNull();
  });
  it("keeps conditions on a question whose short name changes", () => {
    const made = form(), [one, two] = made.steps[0].fields;
    const ruled = changeField(made, two.id, { showIf: { match: "all", rules: [{ field: one.key, is: "filled" }] } } as never), renamed = changeField(ruled, one.id, { key: "givenName" });
    expect(findField(renamed, two.id)?.field.showIf?.rules[0].field).toBe("givenName");
  });
  it("makes short names and reads pasted choices", () => {
    expect(keyFor("Date of birth", [])).toBe("dateOfBirth");
    expect(keyFor("Date of birth", ["dateOfBirth"])).toBe("dateOfBirth2");
    expect(keyFor("जन्म तिथि", [])).toBe("question");
    expect(readChoices("Red\nblue | Dark blue\n\nred\nGreen\tLeaf green")).toEqual([{ value: "Red", label: "Red" }, { value: "blue", label: "Dark blue" }, { value: "Green", label: "Leaf green" }]);
  });
  it("offers only the places an answer fits", () => {
    const targets = PORTAL_PACKS.find((pack) => pack.key === "education")!.mapTargets;
    expect(targetsFor(targets, "email", "SUBMISSION").map((target) => target.key)).toContain("lead.email");
    expect(targetsFor(targets, "text", "SUBMISSION").map((target) => target.key)).not.toContain("lead.email");
    expect(targetsFor(targets, "programme", "SUBMISSION").map((target) => target.key)).toEqual(["application.programId"]);
    expect(targetsFor(targets, "file", "SUBMISSION")).toEqual([]);
  });
});

describe("settings and history in words", () => {
  const options = { programmes: [{ id: "p1", name: "One", stages: [{ id: "a1", name: "Received" }, { id: "b1", name: "Offer" }] }, { id: "p2", name: "Two", stages: [{ id: "a2", name: "received " }] }], opportunityTypes: [] };
  it("sets the words of a stage for every programme that has it", () => {
    const settings = defaultPortalSettings(), stages = stageNames("education", options, settings);
    expect(stages.map((stage) => stage.ids)).toEqual([["a1", "a2"], ["b1"]]);
    const written = writeStage(settings, stages[0], { label: "We have it" });
    expect(written.stageWords).toEqual({ a1: { label: "We have it" }, a2: { label: "We have it" }, "name:received": { label: "We have it" } });
    expect(portalSettingsSchema.safeParse(writeStage(written, stages[1], { hidden: true })).success).toBe(true);
    expect(wordsOfStage(written, stages[0])?.label).toBe("We have it");
    expect(writeStage(written, stages[0], { label: "" }).stageWords).toEqual({});
    expect(stageNames("education", options, { ...settings, pack: { ...settings.pack, programIds: ["p2"] } })).toHaveLength(1);
  });
  it("reads the days for reminders", () => {
    expect(readDays("7, 2 2")).toEqual([2, 7]);
    expect(readDays("")).toEqual([]);
    for (const wrong of ["0", "61", "a", "1,2,3,4,5,6", "1.5"]) expect(readDays(wrong)).toBeNull();
  });
  it("tells what happened", () => {
    expect(logWords({ action: "TO_LIVE", version: 3, details: { note: "New fees" } })).toBe("Version 3 published to live: New fees");
    expect(logWords({ action: "SETTINGS_CHANGED", version: null, details: { changed: ["signIn", "messages"] } })).toBe("Settings changed: sign-in, messages");
    expect(logWords({ action: "UNHEARD_OF", version: null, details: null })).toBe("Something else changed");
  });
  it("pastes choices over the ones a new question starts with, and beside your own", () => {
    const fresh = newField("select", []).options!;
    expect(readChoices("Yes\nNo", keptOptions(fresh)).map((option) => option.label)).toEqual(["Yes", "No"]);
    const own = [{ value: "a", label: "Mine" }];
    expect(readChoices("Yes", keptOptions(own)).map((option) => option.label)).toEqual(["Mine", "Yes"]);
  });
  it("names a language in English for staff and in its own words for visitors", () => {
    expect(languageLabel("hi")).toBe(`Hindi (${languageName("hi")})`);
    expect(languageLabel("en")).toBe("English");
  });
  it("goes back from a shared part to the page it was opened from", () => {
    const document = starterDocument({ packKey: "education", look: "clear", name: "Sample" }), store = createBuilderStore(startState(document, 1));
    store.dispatch({ type: "open", place: { pageId: document.pages[2].id } });
    store.dispatch({ type: "open", place: { partId: document.parts[0].id } });
    store.dispatch({ type: "open", place: { partId: document.parts[1].id } });
    expect(store.get().cameFrom).toBe(document.pages[2].id);
  });
});
