import { createElement, type ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DialogsContext } from "@/components/common/dialogs-context";
import { BuilderBaseContext, BuilderExtrasContext, BuilderUiContext, type BuilderBase, type BuilderUi } from "@/components/portals/builder/builder-context";
import { BuilderWorkspace } from "@/components/portals/builder/builder";
import { BuilderDragging } from "@/components/portals/builder/dragging";
import { FormInspector, FormsMiddle } from "@/components/portals/builder/form-panels";
import { Inspector } from "@/components/portals/builder/inspector";
import { LookPanel } from "@/components/portals/builder/look-panel";
import { AddPanel, LayersPanel, PagesPanel, PartsPanel } from "@/components/portals/builder/page-panels";
import { CommentsPanel, ProblemsPanel, whereWords } from "@/components/portals/builder/problems-panel";
import { CssPanel, FilesPanel, MenusPanel, SitePanel, ThemePanel } from "@/components/portals/builder/site-panels";
import { createBuilderStore, startState } from "@/components/portals/builder/store";
import { TranslationsMiddle } from "@/components/portals/builder/translations-middle";
import { DiffList } from "@/components/portals/diff-list";
import type { PortalAnswer, PortalComment } from "@/components/portals/portal-api";
import { TooltipProvider } from "@/components/ui/tooltip";
import { BLOCKS, makeNode } from "@/lib/portals/blocks";
import { FIELD_TYPES, type FieldType } from "@/lib/portals/forms";
import { portalProblems } from "@/lib/portals/problems";
import { defaultPortalSettings } from "@/lib/portals/settings";
import { starterDocument, STARTER_LOOKS } from "@/lib/portals/starters";
import { newField } from "@/components/portals/builder/forms-edit";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined }), usePathname: () => "/", useSearchParams: () => new URLSearchParams() }));

// Draws every panel once, without a browser: a part that breaks while drawing is found here.

const dialogs = { confirm: async () => false, askText: async () => null } as never, can = { build: true, manage: true, publishLive: false };
const around = (...inside: ReactElement[]) => createElement(DialogsContext.Provider, { value: dialogs }, createElement(TooltipProvider, null, ...inside));
const starting: BuilderUi = { panel: null, middle: "canvas", formId: null, fieldId: null, screen: "base", zoom: "fit", signedIn: false, language: null };
function draw(part: ReactElement, input: { packKey?: string; select?: string; ui?: Partial<BuilderUi>; document?: ReturnType<typeof starterDocument>; readOnly?: boolean; comments?: PortalComment[] } = {}) {
  const packKey = input.packKey ?? "request", document = input.document ?? starterDocument({ packKey, name: "Test portal" }), store = createBuilderStore(startState(document, 1));
  if (input.select) store.dispatch({ type: "select", id: input.select });
  const nothing = () => undefined, base: BuilderBase = { store, portalId: "p", portalName: "Test portal", packKey, can, readOnly: !!input.readOnly, settings: defaultPortalSettings(), assetBase: "/a", edit: nothing, setUi: nothing, setAssets: nothing, reloadComments: nothing, reloadTemplates: nothing };
  return renderToString(around(createElement(BuilderBaseContext.Provider, { value: base }, createElement(BuilderUiContext.Provider, { value: { ...starting, ...input.ui } }, createElement(BuilderExtrasContext.Provider, { value: { assets: [], options: null, comments: input.comments ?? [], templates: [], issues: [] } }, createElement(BuilderDragging, null, part))))));
}
const actions = new Proxy({}, { get: () => () => undefined }) as never;

describe("the builder's screens", () => {
  it("draws the whole builder for every look", () => {
    for (const packKey of ["education", "request"]) for (const look of STARTER_LOOKS) {
      const answer: PortalAnswer = { portal: { id: "p", name: "Test portal", packKey, status: "ACTIVE", settings: defaultPortalSettings(), draft: starterDocument({ packKey, name: "Test portal", look: look.key }), draftRevision: 1, draftUpdatedAt: "2026-12-30T10:00:00.000Z", draftUpdatedBy: null, draftUpdatedVia: "UI", staging: null, live: null }, assets: [], can };
      const html = renderToString(around(createElement(BuilderWorkspace, { answer, narrow: false })));
      expect(html).toContain("Put on staging");
      expect(html).toContain("data-canvas-page");
      const looking = renderToString(around(createElement(BuilderWorkspace, { answer: { ...answer, can: { build: false, manage: false, publishLive: false } }, narrow: false })));
      expect(looking).not.toContain("Put on staging");
      expect(looking).not.toContain(">CSS<");
    }
  });

  it("draws every panel", () => {
    const document = starterDocument({ packKey: "education", name: "Test portal" }), problems = portalProblems(document);
    for (const packKey of ["education", "request"]) for (const panel of [AddPanel, PagesPanel, ThemePanel, MenusPanel, SitePanel, CssPanel, FilesPanel, CommentsPanel, FormsMiddle, TranslationsMiddle, Inspector]) expect(draw(createElement(panel), { packKey }).length, panel.name).toBeGreaterThan(100);
    expect(draw(createElement(LayersPanel, { actions }))).toContain("Layers");
    expect(draw(createElement(PartsPanel, { actions }))).toBeTruthy();
    expect(draw(createElement(ProblemsPanel, { problems, unsaved: true }), { packKey: "education" })).toContain("Check");
    expect(draw(createElement(TranslationsMiddle), { document: { ...document, languages: { ...document.languages, others: ["hi"] } } })).toContain("not translated");
  });

  it("draws the settings and look of every block", () => {
    const document = starterDocument({ packKey: "education", name: "Test portal" }), page = document.pages.find((entry) => entry.path === "")!;
    for (const block of BLOCKS) {
      const node = makeNode(block.type), own = { ...document, pages: document.pages.map((entry) => entry === page ? { ...entry, sections: [...entry.sections, node] } : entry) };
      expect(draw(createElement(Inspector), { document: own, select: node.id, packKey: "education" }), block.type).toContain("Settings");
      expect(draw(createElement(LookPanel, { node }), { document: own, select: node.id }).length, block.type).toBeGreaterThan(100);
    }
  });

  it("draws the settings of every kind of question", () => {
    const document = starterDocument({ packKey: "education", name: "Test portal" }), form = document.forms[0];
    for (const type of Object.keys(FIELD_TYPES) as FieldType[]) {
      const field = newField(type, []), own = { ...document, forms: [{ ...form, steps: [{ ...form.steps[0], fields: [field] }] }] };
      expect(draw(createElement(FormInspector), { document: own, packKey: "education", ui: { middle: "forms", formId: form.id, fieldId: field.id } }).length, type).toBeGreaterThan(100);
      expect(draw(createElement(FormsMiddle), { document: own, packKey: "education", ui: { middle: "forms", formId: form.id, fieldId: field.id } })).toContain(field.label.replace("'", "&#x27;"));
    }
  });

  it("names the place of a comment and what a version changes", () => {
    const document = starterDocument({ packKey: "request", name: "Test portal" }), page = document.pages[0], comment = { id: "c", body: "Please look", pageId: page.id, nodeId: page.sections[0].id, authorId: null, authorName: "Sample person", createdAt: "2026-12-30T10:00:00.000Z", resolvedAt: null };
    expect(whereWords(document, comment)).toContain(page.title);
    expect(draw(createElement(CommentsPanel), { document, comments: [comment] })).toContain("Please look");
    expect(renderToString(createElement(DiffList, { before: document, after: { ...document, theme: { ...document.theme, radius: document.theme.radius + 1 } } }))).toContain("Theme");
    expect(renderToString(createElement(DiffList, { before: document, after: document }))).toContain("Nothing changes");
  });
});
