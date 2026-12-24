"use client";

import { useShortcutLabel } from "@/lib/keyboard-shortcuts";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertCircle, Eye, Pencil, Save, Send, Trash2, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { DndContext, DragOverlay, PointerSensor, pointerWithin, useSensor, useSensors, type CollisionDetection, type DragEndEvent } from "@dnd-kit/core";
import type { Block, BlockDocument } from "@/lib/communication-templates/block-document";
import type { TemplateVariable } from "@/lib/communication-templates/variables";
import { apiFetch } from "@/lib/api";
import { useUnsavedChangesGuard } from "@/hooks/use-unsaved-changes-guard";
import { useAskText, useConfirm } from "@/components/common/dialogs-provider";
import { askAndRenameTemplate } from "@/components/communications/templates/builder/rename";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { BlockCanvas } from "@/components/communications/templates/builder/block-canvas";
import { BlockProperties, DocumentSettings, languageOptions } from "@/components/communications/templates/builder/block-properties";
import { CANVAS_END, DesignCanvas, PALETTE_PREFIX } from "@/components/communications/templates/builder/design-canvas";
import type { StarterDesign } from "@/components/communications/templates/builder/starter-designs";
import { EmailPreview } from "@/components/communications/templates/builder/email-preview";
import { RichTextEditor } from "@/components/communications/templates/builder/rich-text-editor";
import { ApprovalBar } from "@/components/communications/templates/builder/approval-bar";
import { VersionHistoryButton } from "@/components/communications/templates/builder/version-history";
import { FieldInsertProvider, InsertFieldMenu, useCaretInsert, type FieldInsertContextValue } from "@/components/communications/templates/builder/insert-field-menu";
import { contentPayload, draftFromVersion, type BuilderDraft } from "@/components/communications/templates/builder/draft";
import { blockIdsWithIssues, issuesToShow, type IssueArea, describeIssue, type DescribedIssue } from "@/components/communications/templates/builder/issue-copy";
import { ensureVariable, variableLabel } from "@/components/communications/templates/builder/variable-insert";
import {
  blockTypeLabel,
  defaultIdSource,
  duplicateInDocument,
  insertBlock,
  insertBlockBefore,
  joinFooter,
  moveBlockToEnd,
  splitFooter,
  moveBlockBy,
  newBlock,
  removeBlock,
  reorderBody,
  restoreBlock,
  setFooter,
  updateBlock,
} from "@/components/communications/templates/builder/block-model";
import {
  EDITOR_LABELS,
  PURPOSE_LABELS,
  TEMPLATES_PATH,
  type ContentIssue,
  type FieldOption,
  type PreviewResponse,
  type SaveResponse,
  type TemplateEditorKind,
  type TemplatePurposeKind,
  type TemplateVersionView,
} from "@/components/communications/templates/builder/types";
import { segmentedItemClass, segmentedListClass } from "@/components/ui/segmented";
import { cn } from "@/lib/utils";

// Communications P3 WP-3C (LEDGER P3-01 Q5): the email template builder. Drag-and-drop blocks,
// rich text or custom HTML. Saves into WP-3B's template draft API with the content hash as the edit
// token (a frozen version saves as a new version). The preview is rendered on the server and shown
// sandboxed. Nothing here sends; test sends wait for the sending pipeline.
//
// UI audit Batch C (2026-12-16): approval actions in the builder (TB-17), "Insert field" that declares
// variables (TB-20), plain-word problems that select their block (TB-03/TB-21), three panes with a
// sticky true-width preview and Edit / Preview tabs below xl (TB-18/TB-24), unsaved-changes guard,
// Ctrl/Cmd+S and undo of the last delete (TB-19/TB-23), versions (TB-27), notes and language (TB-28).

export { contentPayload, draftFromVersion, type BuilderDraft };

/** Stands for "the content has problems"; what the author reads depends on which are shown. */
const PREVIEW_WAITING = "Fix the problems listed above to update the preview.";

function issuesOf(error: unknown): ContentIssue[] {
  const body = (error as { body?: { issues?: ContentIssue[] } })?.body;
  return Array.isArray(body?.issues) ? body.issues : [];
}

/** Whether a key press happened in a place with its own undo (text fields, the rich-text editor). */
function inEditableField(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element || typeof element.closest !== "function") return false;
  return !!element.closest("input, textarea, select, [contenteditable='true'], [role='textbox']");
}

export type DeletedBlock = { block: Block; index: number };

/** TB-23: what to remember when a block is deleted, so the last delete can be undone. */
export function deletionOf(doc: BlockDocument, id: string): DeletedBlock | null {
  const index = doc.blocks.findIndex((block) => block.id === id);
  return index === -1 ? null : { block: doc.blocks[index], index };
}

function VariablesPanel({ variables, fields, onChange }: { variables: TemplateVariable[]; fields: FieldOption[]; onChange: (variables: TemplateVariable[]) => void }) {
  const set = (index: number, patch: Partial<TemplateVariable>) => onChange(variables.map((variable, i) => (i === index ? { ...variable, ...patch } : variable)));
  return (
    <div className="space-y-2">
      {variables.length ? null : <p className="text-xs text-muted-foreground">No fields yet. Use &quot;Insert field&quot; in the subject or the text to add one.</p>}
      {variables.map((variable, index) => (
        <fieldset key={index} className="grid gap-2 rounded-lg border p-2 sm:grid-cols-2">
          <legend className="px-1 text-xs font-medium">{variableLabel(variable.key, variables, fields)} <span className="font-mono text-muted-foreground">{`{{${variable.key || "key"}}}`}</span></legend>
          <label className="space-y-1 text-xs">
            <span>Key (used as {"{{key}}"})</span>
            <Input value={variable.key} maxLength={48} onChange={(event) => set(index, { key: event.target.value.toLowerCase().replace(/[^a-z0-9_]/g, "_") })} />
          </label>
          <div className="space-y-1 text-xs">
            <span id={`variable-field-${index}`}>Field</span>
            <Select
              value={`${variable.source}:${variable.fieldId}`}
              onValueChange={(value) => {
                const [source, ...rest] = value.split(":");
                const field = fields.find((item) => item.source === source && item.fieldId === rest.join(":"));
                set(index, { source: source as TemplateVariable["source"], fieldId: rest.join(":"), ...(field ? { label: field.label.slice(0, 80) } : {}) });
              }}
            >
              <SelectTrigger className="w-full" aria-labelledby={`variable-field-${index}`}><SelectValue placeholder="Choose a field" /></SelectTrigger>
              <SelectContent>
                {fields.map((field) => <SelectItem key={`${field.source}:${field.fieldId}`} value={`${field.source}:${field.fieldId}`}>{field.label}{field.custom ? " (custom)" : ""}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <label className="space-y-1 text-xs">
            <span>Default (when empty or hidden)</span>
            <Input value={variable.default ?? ""} maxLength={500} onChange={(event) => set(index, { default: event.target.value || null })} />
          </label>
          <div className="flex items-end justify-between gap-2">
            <label className="flex items-center gap-1.5 text-xs">
              <Checkbox checked={variable.required} onCheckedChange={(checked) => set(index, { required: checked === true })} />
              Required
            </label>
            <Button type="button" variant="ghost" size="xs" onClick={() => onChange(variables.filter((_, i) => i !== index))}><Trash2 /> Remove</Button>
          </div>
        </fieldset>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <InsertFieldMenu label="Add a field" onInsert={() => undefined} disabled={variables.length >= 100} />
      </div>
      <p className="text-xs text-muted-foreground">Only fields you can read are listed. A field used in the email must be listed here; &quot;Insert field&quot; adds it for you.</p>
    </div>
  );
}

function SubjectInput({ id, value, onChange }: { id: string; value: string; onChange: (value: string) => void }) {
  const caret = useCaretInsert<HTMLInputElement>(value, (next) => onChange(next.slice(0, 300)));
  return (
    <div className="flex items-center gap-1">
      <Input ref={caret.ref} id={id} value={value} maxLength={300} onChange={(event) => onChange(event.target.value.replace(/[\r\n]+/g, " "))} />
      <InsertFieldMenu compact label="Insert a field into the subject" onInsert={caret.insert} />
    </div>
  );
}

function CodeArea({ id, label, value, onChange, rows, mono, allowSystem = true }: { id: string; label: string; value: string; onChange: (value: string) => void; rows: number; mono?: boolean; allowSystem?: boolean }) {
  const caret = useCaretInsert<HTMLTextAreaElement>(value, onChange, !mono);
  return (
    <div className="space-y-1 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={id} className="font-medium">{label}</label>
        <InsertFieldMenu allowSystem={allowSystem} onInsert={caret.insert} />
      </div>
      <Textarea ref={caret.ref} id={id} value={value} rows={rows} className={mono ? "font-mono text-xs" : undefined} onChange={(event) => onChange(event.target.value)} />
    </div>
  );
}

// What the pointer is over while dragging in the design: a block when there is one under it, otherwise the email itself ("at the end").
const designCollisions: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  const blocks = hits.filter((hit) => hit.id !== CANVAS_END);
  return blocks.length ? blocks : hits;
};

export function TemplateBuilder({ initial, newEditorType = "blocks" }: { initial: TemplateVersionView | null; newEditorType?: Exclude<TemplateEditorKind, "plain"> }) {
  const saveKeys = useShortcutLabel({ key: "s", meta: true });
  const router = useRouter();
  const ids = useId();
  const fieldIds = { name: `${ids}-name`, subject: `${ids}-subject`, html: `${ids}-html`, text: `${ids}-text`, variables: `${ids}-variables` };
  const [version, setVersion] = useState<TemplateVersionView | null>(initial);
  const [draft, setDraft] = useState<BuilderDraft>(() => draftFromVersion(initial, newEditorType));
  const draftRef = useRef(draft);
  useEffect(() => { draftRef.current = draft; }, [draft]);
  const [dirty, setDirty] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [fields, setFields] = useState<FieldOption[]>([]);
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [loadImages, setLoadImages] = useState(false);
  const [issues, setIssues] = useState<ContentIssue[]>([]);
  const [warnings, setWarnings] = useState<ContentIssue[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveAttempted, setSaveAttempted] = useState(false);
  // S1: which parts the author has been in and left; their problems show, the others wait.
  const [leftAreas, setLeftAreas] = useState<ReadonlySet<IssueArea>>(() => new Set());
  const leave = useCallback((area: IssueArea) => setLeftAreas((current) => (current.has(area) ? current : new Set(current).add(area))), []);
  const [lastDeleted, setLastDeleted] = useState<DeletedBlock | null>(null);
  const [variablesOpen, setVariablesOpen] = useState(false);
  // Below xl the builder shows one pane at a time: Edit (blocks and settings) or Preview.
  const [pane, setPane] = useState<"edit" | "preview">("edit");
  // The middle of the block builder: the design to click and drag in, or the exact email.
  const [centre, setCentre] = useState<"design" | "preview">("design");
  const [dragLabel, setDragLabel] = useState<string | null>(null);
  const designSensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const confirm = useConfirm();
  const previewSeq = useRef(0);

  // TB-19: closing, reloading or following a link with unsaved work asks first.
  useUnsavedChangesGuard(dirty, "your template changes");

  useEffect(() => {
    apiFetch<FieldOption[]>("/communications/templates/variables").then(setFields, () => setFields([]));
  }, []);

  const change = useCallback((patch: Partial<BuilderDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setDirty(true);
  }, []);
  // TB-22: rename a saved template (every version). The name isn't part of the draft's content, so
  // unsaved edits are kept and nothing is marked changed.
  const askText = useAskText();
  const renameSaved = async () => {
    if (!version) return;
    try {
      const name = await askAndRenameTemplate(askText, { id: version.id, name: version.name });
      if (!name) return;
      setVersion((current) => (current ? { ...current, name } : current));
      setDraft((current) => ({ ...current, name }));
      toast.success(`Renamed to “${name}”`);
    } catch (error) {
      toast.error((error as Error)?.message ?? "The template couldn't be renamed");
    }
  };
  const changeDesign = useCallback((update: (doc: BlockDocument) => BlockDocument) => {
    setDraft((current) => (current.design ? { ...current, design: update(current.design) } : current));
    setDirty(true);
  }, []);

  // TB-20: "Insert field" declares the variable (or reuses the one bound to that field).
  const declare = useCallback((field: FieldOption) => {
    try {
      const result = ensureVariable(draftRef.current.variables, field);
      if (result.added) {
        draftRef.current = { ...draftRef.current, variables: result.variables };
        setDraft((current) => ({ ...current, variables: ensureVariable(current.variables, field).variables }));
        setDirty(true);
      }
      return result.key;
    } catch {
      toast.error("A template can use at most 100 fields.");
      return null;
    }
  }, []);
  const insertContext = useMemo<FieldInsertContextValue>(() => ({ fields, variables: draft.variables, declare }), [fields, draft.variables, declare]);

  const payload = useMemo(() => contentPayload(draft), [draft]);

  // Live preview (server-rendered, debounced). Validation problems come back as issues.
  useEffect(() => {
    const seq = ++previewSeq.current;
    const timer = setTimeout(async () => {
      setPreviewLoading(true);
      try {
        const result = await apiFetch<PreviewResponse>("/communications/templates/preview", { method: "POST", body: JSON.stringify({ content: payload, channel: "EMAIL", loadImages }) });
        if (seq !== previewSeq.current) return;
        setPreview(result);
        setPreviewError(null);
        setIssues([]);
        setWarnings(result.warnings ?? []);
      } catch (error) {
        if (seq !== previewSeq.current) return;
        const found = issuesOf(error);
        setIssues(found);
        setPreviewError(found.length ? PREVIEW_WAITING : ((error as Error)?.message ?? "The preview couldn't be rendered."));
      } finally {
        if (seq === previewSeq.current) setPreviewLoading(false);
      }
    }, 1000); // ≤ 60 previews a minute, the server's per-user preview limit
    return () => clearTimeout(timer);
  }, [payload, loadImages]);

  const frozen = !!version && !version.editable;
  const canSave = !saving && (dirty || !version);

  const save = async () => {
    setSaveAttempted(true);
    if (!draft.name.trim()) {
      setIssues([{ code: "NAME_REQUIRED", location: "name" }]);
      return;
    }
    setSaving(true);
    try {
      let result: SaveResponse;
      if (!version) {
        result = await apiFetch<SaveResponse>("/communications/templates", { method: "POST", body: JSON.stringify({ ...payload, channel: "EMAIL", name: draft.name.trim(), locale: draft.locale }) });
      } else if (version.editable) {
        result = await apiFetch<SaveResponse>(`/communications/templates/${encodeURIComponent(version.id)}`, { method: "PATCH", body: JSON.stringify({ ...payload, expectedContentHash: version.contentHash }) });
      } else {
        result = await apiFetch<SaveResponse>(`/communications/templates/${encodeURIComponent(version.id)}/versions`, { method: "POST", body: JSON.stringify(payload) });
      }
      setVersion(result.template);
      setDraft(draftFromVersion(result.template));
      setDirty(false);
      setIssues([]);
      setSaveAttempted(false);
      setLastDeleted(null);
      setWarnings(result.warnings ?? []);
      toast.success(version && !version.editable ? `Saved as version ${result.template.version}` : "Template saved", { description: "Next: submit it for approval so campaigns can use it." });
      if (!version || result.template.id !== version.id) router.replace(`${TEMPLATES_PATH}/${encodeURIComponent(result.template.id)}`);
    } catch (error) {
      const found = issuesOf(error);
      setIssues(found);
      if (!found.length) toast.error((error as Error)?.message ?? "The template couldn't be saved");
    } finally {
      setSaving(false);
    }
  };
  const saveRef = useRef(save);
  useEffect(() => { saveRef.current = save; });

  const undoDelete = useCallback((deleted: DeletedBlock) => {
    changeDesign((doc) => restoreBlock(doc, deleted.block, deleted.index));
    setSelectedId(deleted.block.id);
    setLastDeleted((current) => (current?.block.id === deleted.block.id ? null : current));
  }, [changeDesign]);

  const deleteBlock = (id: string) => {
    const doc = draftRef.current.design;
    const deleted = doc ? deletionOf(doc, id) : null;
    changeDesign((current) => removeBlock(current, id));
    if (selectedId === id) setSelectedId(null);
    if (!deleted) return;
    setLastDeleted(deleted);
    toast(`${blockTypeLabel(deleted.block.type)} block deleted`, { action: { label: "Undo", onClick: () => undoDelete(deleted) } });
  };

  // TB-19 / TB-23: Ctrl/Cmd+S saves; Ctrl/Cmd+Z outside a text field undoes the last block delete.
  const shortcuts = useRef({ canSave, lastDeleted, undoDelete });
  useEffect(() => { shortcuts.current = { canSave, lastDeleted, undoDelete }; });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === "s") {
        event.preventDefault();
        if (shortcuts.current.canSave) void saveRef.current();
      } else if (key === "z" && !event.shiftKey && shortcuts.current.lastDeleted && !inEditableField(event.target)) {
        event.preventDefault();
        shortcuts.current.undoDelete(shortcuts.current.lastDeleted);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const scrollToBlock = (id: string) => {
    requestAnimationFrame(() => document.querySelector(`[data-block-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
  };

  // TB-21: clicking a problem selects its block (or focuses its field).
  const goToIssue = (issue: DescribedIssue) => {
    setPane("edit");
    if (issue.blockId) {
      setSelectedId(issue.blockId);
      scrollToBlock(issue.blockId);
      return;
    }
    const target = issue.area === "name" ? fieldIds.name : issue.area === "subject" ? fieldIds.subject : issue.area === "html" ? fieldIds.html : issue.area === "text" ? fieldIds.text : issue.area === "variables" ? fieldIds.variables : null;
    if (issue.area === "variables") setVariablesOpen(true);
    if (target) requestAnimationFrame(() => {
      const element = document.getElementById(target);
      element?.scrollIntoView({ block: "center", behavior: "smooth" });
      if (element && "focus" in element) (element as HTMLElement).focus({ preventScroll: true });
    });
  };

  const context = { doc: draft.design, variables: draft.variables, fields };
  const described = issuesToShow(issues.slice(0, 30).map((issue) => describeIssue(issue, context)), { checkAll: saveAttempted, left: leftAreas });
  const describedWarnings = warnings.slice(0, 20).map((warning) => describeIssue(warning, context));
  const shownBlocks = new Set(described.map((issue) => issue.blockId));
  const issueIds = new Set([...blockIdsWithIssues(issues, draft.design)].filter((id) => shownBlocks.has(id)));
  // Problems that aren't shown yet: say what the preview waits for instead of an error.
  const previewWaiting = previewError === PREVIEW_WAITING && !described.length;
  // A block dropped from the list goes above the block it is dropped on; a block of the email moves there.
  const onDesignDrop = (event: DragEndEvent) => {
    setDragLabel(null);
    const activeId = String(event.active.id);
    const overId = event.over ? String(event.over.id) : null;
    if (!overId) return;
    if (activeId.startsWith(PALETTE_PREFIX)) {
      const block = newBlock(activeId.slice(PALETTE_PREFIX.length) as Block["type"]);
      changeDesign((doc) => insertBlockBefore(doc, block, overId === CANVAS_END ? null : overId));
      setSelectedId(block.id);
      return;
    }
    if (overId === CANVAS_END) changeDesign((doc) => moveBlockToEnd(doc, activeId));
    else if (overId !== activeId) changeDesign((doc) => reorderBody(doc, activeId, overId));
  };
  // A ready-made design replaces the blocks (never the footer or the email's settings), after asking when there is something to lose.
  const applyStarter = async (design: StarterDesign) => {
    const current = draftRef.current.design;
    if (!current) return;
    if (splitFooter(current).body.length && !(await confirm({ title: `Use "${design.name}"?`, description: "It replaces the blocks you have now. The footer and the email settings stay.", confirmLabel: "Replace the blocks", destructive: true }))) return;
    const nameField = fields.find((field) => field.source === "lead" && field.fieldId === "lead_name");
    const nameKey = nameField ? declare(nameField) : null;
    const blocks = design.blocks(nameKey ?? null);
    changeDesign((doc) => joinFooter(doc, blocks, splitFooter(doc).footer));
    setSelectedId(blocks[0]?.id ?? null);
    setCentre("design");
  };

  const selected = draft.design?.blocks.find((block) => block.id === selectedId) ?? null;
  const labelFor = (key: string) => variableLabel(key, draft.variables, fields);

  const variablesSection = (
    <details
      id={fieldIds.variables}
      tabIndex={-1}
      open={variablesOpen}
      onToggle={(event) => setVariablesOpen((event.currentTarget as HTMLDetailsElement).open)}
      className="rounded-xl border bg-card px-3 py-2"
    >
      <summary className="cursor-pointer text-sm font-semibold">Variables ({draft.variables.length})</summary>
      <div className="pt-2" onBlur={() => leave("variables")}>
        <VariablesPanel variables={draft.variables} fields={fields} onChange={(variables) => change({ variables })} />
      </div>
    </details>
  );

  return (
    <FieldInsertProvider value={insertContext}>
      <div className="space-y-4" data-testid="template-builder">
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
          <div className="space-y-1 text-sm">
            <label htmlFor={fieldIds.name} className="font-medium">Name</label>
            {version ? (
              <div className="flex min-w-0 items-center gap-2">
                <Input id={fieldIds.name} value={draft.name} maxLength={120} disabled aria-describedby={`${fieldIds.name}-hint`} />
                <Button type="button" size="sm" variant="outline" onClick={() => void renameSaved()}>Rename…</Button>
              </div>
            ) : (
              <Input id={fieldIds.name} value={draft.name} maxLength={120} onBlur={() => leave("name")} onChange={(event) => change({ name: event.target.value })} />
            )}
            {version ? <p id={`${fieldIds.name}-hint`} className="text-xs text-muted-foreground">Rename changes the name of every version; the content and approvals stay as they are.</p> : null}
          </div>
          <div className="space-y-1 text-sm xl:col-span-2">
            <label htmlFor={fieldIds.subject} className="font-medium">Subject</label>
            <div onBlur={() => leave("subject")}><SubjectInput id={fieldIds.subject} value={draft.subject} onChange={(subject) => change({ subject })} /></div>
          </div>
          <div className="space-y-1 text-sm">
            <label htmlFor={`${ids}-purpose`} className="font-medium">Purpose</label>
            <Select
              value={draft.purpose}
              onValueChange={(value) => {
                const purpose = value as TemplatePurposeKind;
                change({ purpose, ...(draft.design && purpose === "MARKETING" ? { design: setFooter(draft.design, true, defaultIdSource) } : {}) });
              }}
            >
              <SelectTrigger id={`${ids}-purpose`} className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                {(Object.keys(PURPOSE_LABELS) as TemplatePurposeKind[]).map((purpose) => <SelectItem key={purpose} value={purpose}>{PURPOSE_LABELS[purpose]}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        </div>

        <details className="rounded-xl border bg-card px-3 py-2 text-sm">
          <summary className="cursor-pointer font-medium">Details: notes and language</summary>
          <div className="grid gap-3 pt-2 md:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
            <label className="space-y-1">
              <span className="font-medium">Notes (optional)</span>
              <Input value={draft.description} maxLength={500} placeholder="What this template is for. Only admins see this." onChange={(event) => change({ description: event.target.value.replace(/[\r\n]+/g, " ") })} />
            </label>
            <div className="space-y-1">
              <label htmlFor={`${ids}-locale`} className="font-medium">Template language</label>
              <Select value={draft.locale} disabled={!!version} onValueChange={(locale) => change({ locale })}>
                <SelectTrigger id={`${ids}-locale`} className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {languageOptions(draft.locale).map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                </SelectContent>
              </Select>
              {version ? <p className="text-xs text-muted-foreground">Set when the template is first saved.</p> : null}
            </div>
          </div>
        </details>

        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{EDITOR_LABELS[draft.editorType]}</span>
          {version ? <span>· Version {version.version}</span> : <span>· New template</span>}
          {frozen ? <span className="text-amber-700 dark:text-amber-400">· This version is frozen; saving creates a new version.</span> : null}
          {dirty ? <span className="font-medium text-foreground">· Unsaved changes</span> : null}
          <div className="ml-auto flex flex-wrap items-center gap-1">
            {version ? <VersionHistoryButton version={version} /> : null}
            <span title="Test emails become available with the new sending pipeline." className="inline-flex">
              <Button type="button" size="sm" variant="ghost" disabled aria-describedby={`${ids}-test-hint`}><Send /> Send test</Button>
            </span>
            <span id={`${ids}-test-hint`} className="sr-only">Test emails aren&apos;t available yet. They become available with the new sending pipeline.</span>
            <Button type="button" size="sm" onClick={() => void save()} disabled={!canSave} aria-keyshortcuts="Control+S Meta+S" title={`Save (${saveKeys})`}>
              <Save /> {saving ? "Saving…" : frozen ? "Save as new version" : "Save"}
            </Button>
          </div>
        </div>

        <ApprovalBar version={version} dirty={dirty} onChanged={setVersion} />

        {described.length ? (
          <div role="alert" className="rounded-xl border border-destructive/40 bg-destructive/5 p-3">
            <p className="text-sm font-medium text-destructive">{saveAttempted ? "Fix these before saving:" : "To fix:"}</p>
            <ul className="mt-1 space-y-0.5 text-xs text-destructive" aria-label="Problems">
              {described.map((issue, index) => (
                <li key={`${issue.text}-${index}`} className="flex items-start gap-1">
                  <AlertCircle className="mt-0.5 size-3 shrink-0" aria-hidden />
                  {issue.blockId || issue.area ? (
                    <button type="button" className="text-left underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => goToIssue(issue)}>
                      {issue.text}
                    </button>
                  ) : (
                    <span>{issue.text}</span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {describedWarnings.length ? (
          <ul className="space-y-0.5 text-xs text-amber-700 dark:text-amber-400" aria-label="Warnings">
            {describedWarnings.map((warning, index) => (
              <li key={`${warnings[index].code}-${index}`}>
                {warning.blockId || warning.area ? <button type="button" className="text-left hover:underline" onClick={() => goToIssue(warning)}>{warning.text}</button> : warning.text}
              </li>
            ))}
          </ul>
        ) : null}

        <div role="group" aria-label="Show" className={cn(segmentedListClass, "xl:hidden")}>
          {(["edit", "preview"] as const).map((key) => (
            <button
              key={key}
              type="button"
              aria-pressed={pane === key}
              onClick={() => setPane(key)}
              className={segmentedItemClass(pane === key)}
            >
              {key === "edit" ? <Pencil aria-hidden /> : <Eye aria-hidden />}
              {key === "edit" ? "Edit" : "Preview"}
            </button>
          ))}
        </div>

        {/* Wide screens, block builder: blocks on the left, the email in the middle, settings on the right (second UI review, 23 Dec 2026). */}
        <DndContext sensors={designSensors} collisionDetection={designCollisions} onDragStart={(event) => { const id = String(event.active.id); setDragLabel(id.startsWith(PALETTE_PREFIX) ? blockTypeLabel(id.slice(PALETTE_PREFIX.length) as Block["type"]) : blockTypeLabel(draftRef.current.design?.blocks.find((block) => block.id === id)?.type ?? "text")); setCentre("design"); }} onDragEnd={onDesignDrop} onDragCancel={() => setDragLabel(null)}>
        <div className={cn("grid gap-4 xl:items-start", draft.editorType === "blocks" ? "xl:grid-cols-[300px_minmax(0,1fr)_340px]" : "xl:grid-cols-2")} data-testid="builder-panes">
          <div className={cn("grid min-w-0 items-start gap-4", draft.editorType === "blocks" ? "md:grid-cols-2 xl:contents" : "", pane === "preview" && (draft.editorType === "blocks" ? "hidden xl:contents" : "hidden xl:grid"))}>
            {draft.editorType === "blocks" && draft.design ? (
              <>
                <section aria-labelledby="builder-blocks" className="min-w-0 space-y-2 xl:sticky xl:top-[calc(var(--app-header-offset)+12px)] xl:order-1 xl:max-h-[calc(100dvh-var(--app-header-offset)-24px)] xl:overflow-y-auto xl:pr-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 id="builder-blocks" className="text-base font-semibold">Blocks</h2>
                    {lastDeleted ? (
                      <Button type="button" variant="outline" size="xs" onClick={() => undoDelete(lastDeleted)} aria-keyshortcuts="Control+Z Meta+Z">
                        <Undo2 /> Undo delete ({blockTypeLabel(lastDeleted.block.type)})
                      </Button>
                    ) : null}
                  </div>
                  <BlockCanvas
                    doc={draft.design}
                    selectedId={selectedId}
                    purpose={draft.purpose}
                    issueIds={issueIds}
                    dragPalette
                    actions={{
                      onSelect: setSelectedId,
                      onReorder: (activeId, overId) => changeDesign((doc) => reorderBody(doc, activeId, overId)),
                      onMove: (id, delta) => changeDesign((doc) => moveBlockBy(doc, id, delta)),
                      onDuplicate: (id) => changeDesign((doc) => duplicateInDocument(doc, id)),
                      onDelete: deleteBlock,
                      onAdd: (type) => {
                        const block = newBlock(type);
                        changeDesign((doc) => insertBlock(doc, block, selectedId));
                        setSelectedId(block.id);
                        scrollToBlock(block.id);
                      },
                      onToggleFooter: (on) => changeDesign((doc) => setFooter(doc, on)),
                      onStarter: () => {
                        const blocks = [newBlock("heading"), newBlock("text"), newBlock("button")];
                        changeDesign((doc) => blocks.reduce((current, block) => insertBlock(current, block), doc));
                        setSelectedId(blocks[0].id);
                      },
                    }}
                  />
                </section>
                <div className="min-w-0 space-y-4 md:sticky md:top-[calc(var(--app-header-offset)+12px)] md:max-h-[calc(100dvh-var(--app-header-offset)-24px)] md:overflow-y-auto md:pr-1 xl:order-3">
                  <section aria-labelledby="builder-properties" className="space-y-2" onBlur={() => leave("blocks")}>
                    <h2 id="builder-properties" className="text-base font-semibold">{selected ? `${blockTypeLabel(selected.type)} settings` : "Email settings"}</h2>
                    {selected ? (
                      <BlockProperties key={selected.id} block={selected} variables={draft.variables} purpose={draft.purpose} onChange={(next) => changeDesign((doc) => updateBlock(doc, selected.id, () => next as typeof selected))} />
                    ) : (
                      <>
                        <p className="text-xs text-muted-foreground">Select a block to change it. These settings apply to the whole email.</p>
                        <DocumentSettings settings={draft.design.settings} onChange={(settings) => changeDesign((doc) => ({ ...doc, settings }))} />
                      </>
                    )}
                    {selected ? <Button type="button" variant="link" size="xs" onClick={() => setSelectedId(null)}>Back to email settings</Button> : null}
                  </section>
                  {variablesSection}
                </div>
              </>
            ) : null}
            {draft.editorType === "rich_text" && draft.richText ? (
              <>
                <section aria-labelledby="builder-rich" className="min-w-0 space-y-2" onBlur={() => leave("message")}>
                  <h2 id="builder-rich" className="text-base font-semibold">Message</h2>
                  <RichTextEditor
                    label="Message"
                    value={draft.richText.doc}
                    variables={draft.variables}
                    onChange={(doc) => change({ richText: { schemaVersion: 1, type: "rich_text", doc } })}
                    insertMenu={(insert) => <InsertFieldMenu onInsert={(token) => insert(token.slice(2, -2))} />}
                  />
                  {draft.purpose === "MARKETING" ? <p className="text-xs text-muted-foreground">The unsubscribe link and postal address are added below the message.</p> : null}
                </section>
                <div className="min-w-0 space-y-4">{variablesSection}</div>
              </>
            ) : null}
            {draft.editorType === "custom_html" ? (
              <>
                <section aria-labelledby="builder-html" className="min-w-0 space-y-3">
                  <h2 id="builder-html" className="text-base font-semibold">Custom HTML</h2>
                  <p className="text-xs text-muted-foreground">
                    The HTML is sanitized on the server when you save and again when it is sent: scripts, forms, frames, event handlers, unsafe links and styles are removed. Images must use https addresses.
                    {draft.purpose === "MARKETING" ? " Marketing email must contain a link to {{system.unsubscribe_url}} and {{system.postal_address}}." : ""}
                  </p>
                  <div onBlur={() => leave("html")}><CodeArea id={fieldIds.html} label="HTML" value={draft.htmlBody} rows={16} mono onChange={(htmlBody) => change({ htmlBody })} /></div>
                  <div onBlur={() => leave("text")}><CodeArea id={fieldIds.text} label="Plain-text version" value={draft.textBody} rows={6} onChange={(textBody) => change({ textBody })} /></div>
                </section>
                <div className="min-w-0 space-y-4">{variablesSection}</div>
              </>
            ) : null}
          </div>
          <section aria-labelledby="builder-preview" className={cn("min-w-0 space-y-2 xl:sticky xl:top-[calc(var(--app-header-offset)+12px)] xl:max-h-[calc(100dvh-var(--app-header-offset)-24px)] xl:self-start xl:overflow-y-auto", draft.editorType === "blocks" && "xl:order-2", pane === "edit" && "hidden xl:block")}>
            {draft.editorType === "blocks" && draft.design ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 id="builder-preview" className="text-base font-semibold">{centre === "design" ? "Design" : "Preview"}</h2>
                  <div role="group" aria-label="Show the email as" className={segmentedListClass}>
                    {(["design", "preview"] as const).map((key) => (
                      <button key={key} type="button" aria-pressed={centre === key} onClick={() => setCentre(key)} className={segmentedItemClass(centre === key)}>
                        {key === "design" ? <Pencil aria-hidden /> : <Eye aria-hidden />}
                        {key === "design" ? "Design" : "Preview"}
                      </button>
                    ))}
                  </div>
                </div>
                {centre === "design" ? (
                  <>
                    <p className="text-xs text-muted-foreground">Click a block to change it on the right. Drag it to move it, or drag a new block in from the left. Preview shows the exact email.</p>
                    <DesignCanvas doc={draft.design} selectedId={selectedId} onSelect={setSelectedId} issueIds={issueIds} variableLabel={labelFor} onStarter={(design) => void applyStarter(design)} />
                  </>
                ) : (
                  <EmailPreview preview={preview} loading={previewLoading} loadImages={loadImages} onLoadImagesChange={setLoadImages} error={previewWaiting ? null : previewError} hint={previewWaiting ? "The preview shows once the email has a subject and some content." : null} variableLabel={labelFor} />
                )}
              </>
            ) : (
              <>
                <h2 id="builder-preview" className="text-base font-semibold">Preview</h2>
                <EmailPreview preview={preview} loading={previewLoading} loadImages={loadImages} onLoadImagesChange={setLoadImages} error={previewWaiting ? null : previewError} hint={previewWaiting ? "The preview shows once the email has a subject and some content." : null} variableLabel={labelFor} />
              </>
            )}
          </section>
        </div>
        <DragOverlay dropAnimation={null}>{dragLabel ? <div className="pointer-events-none inline-flex items-center rounded-lg border border-primary bg-card px-3 py-1.5 text-sm font-medium shadow-md">{dragLabel}</div> : null}</DragOverlay>
        </DndContext>
      </div>
    </FieldInsertProvider>
  );
}
