"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Plus, Save, Trash2 } from "lucide-react";
import { toast } from "sonner";
import type { BlockDocument, RichTextDocument } from "@/lib/communication-templates/block-document";
import type { TemplateVariable } from "@/lib/communication-templates/variables";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { BlockCanvas } from "@/components/communications/templates/builder/block-canvas";
import { BlockProperties, DocumentSettings } from "@/components/communications/templates/builder/block-properties";
import { EmailPreview } from "@/components/communications/templates/builder/email-preview";
import { RichTextEditor } from "@/components/communications/templates/builder/rich-text-editor";
import {
  blockTypeLabel,
  defaultIdSource,
  duplicateInDocument,
  emptyDocument,
  insertBlock,
  moveBlockBy,
  newBlock,
  paragraphDoc,
  removeBlock,
  reorderBody,
  setFooter,
  updateBlock,
} from "@/components/communications/templates/builder/block-model";
import {
  EDITOR_LABELS,
  PURPOSE_LABELS,
  TEMPLATES_PATH,
  issueText,
  type ContentIssue,
  type FieldOption,
  type PreviewResponse,
  type SaveResponse,
  type TemplateEditorKind,
  type TemplatePurposeKind,
  type TemplateVersionView,
} from "@/components/communications/templates/builder/types";

// Communications P3 WP-3C (LEDGER P3-01 Q5): the email template builder. Drag-and-drop blocks,
// rich text or custom HTML. Saves into WP-3B's template draft API with the content hash as the edit
// token (a frozen version saves as a new version). The preview is rendered on the server and shown
// sandboxed. Nothing here sends; test sends wait for the sending pipeline.

export type BuilderDraft = {
  name: string;
  locale: string;
  subject: string;
  purpose: TemplatePurposeKind;
  editorType: Exclude<TemplateEditorKind, "plain">;
  design: BlockDocument | null;
  richText: RichTextDocument | null;
  htmlBody: string;
  textBody: string;
  variables: TemplateVariable[];
  description: string;
};

export function draftFromVersion(version: TemplateVersionView | null, editorType: Exclude<TemplateEditorKind, "plain"> = "blocks"): BuilderDraft {
  const kind = (version?.editorType && version.editorType !== "plain" ? version.editorType : editorType) as BuilderDraft["editorType"];
  const purpose = (version?.purpose ?? "MARKETING") as TemplatePurposeKind;
  return {
    name: version?.name ?? "",
    locale: version?.locale ?? "en",
    subject: version?.subject ?? "",
    purpose,
    editorType: kind,
    design: kind === "blocks" ? ((version?.designJson as BlockDocument | null) ?? emptyDocument(purpose)) : null,
    richText: kind === "rich_text" ? ((version?.designJson as RichTextDocument | null) ?? { schemaVersion: 1, type: "rich_text", doc: paragraphDoc("Write your message here.") }) : null,
    htmlBody: kind === "custom_html" ? (version?.htmlBody ?? "<p>Hello {{first_name}}</p>\n<p><a href=\"{{system.unsubscribe_url}}\">Unsubscribe</a></p>\n<p>{{system.postal_address}}</p>") : "",
    textBody: kind === "custom_html" ? (version?.textBody ?? "") : "",
    variables: version?.variables ?? [],
    description: version?.description ?? "",
  };
}

/** The body the WP-3B content schema accepts (strict): only the fields for this editor type. */
export function contentPayload(draft: BuilderDraft) {
  const base = {
    editorType: draft.editorType,
    purpose: draft.purpose,
    subject: draft.subject,
    variables: draft.variables,
    description: draft.description.trim() ? draft.description.trim() : null,
  };
  if (draft.editorType === "blocks") return { ...base, designJson: draft.design };
  if (draft.editorType === "rich_text") return { ...base, designJson: draft.richText };
  return { ...base, htmlBody: draft.htmlBody, textBody: draft.textBody };
}

function issuesOf(error: unknown): ContentIssue[] {
  const body = (error as { body?: { issues?: ContentIssue[] } })?.body;
  return Array.isArray(body?.issues) ? body.issues : [];
}

function VariablesPanel({ variables, fields, onChange }: { variables: TemplateVariable[]; fields: FieldOption[]; onChange: (variables: TemplateVariable[]) => void }) {
  const set = (index: number, patch: Partial<TemplateVariable>) => onChange(variables.map((variable, i) => (i === index ? { ...variable, ...patch } : variable)));
  return (
    <div className="space-y-2">
      {variables.map((variable, index) => (
        <fieldset key={index} className="grid gap-2 rounded-lg border p-2 sm:grid-cols-2">
          <legend className="px-1 text-xs font-medium">{`{{${variable.key || "key"}}}`}</legend>
          <label className="space-y-1 text-xs">
            <span>Key</span>
            <Input value={variable.key} maxLength={48} onChange={(event) => set(index, { key: event.target.value.toLowerCase().replace(/[^a-z0-9_]/g, "_") })} />
          </label>
          <label className="space-y-1 text-xs">
            <span>Field</span>
            <select
              className="h-10 w-full rounded-md border border-input bg-card px-2 text-sm"
              value={`${variable.source}:${variable.fieldId}`}
              onChange={(event) => {
                const [source, fieldId] = event.target.value.split(":");
                set(index, { source: source as TemplateVariable["source"], fieldId });
              }}
            >
              {fields.map((field) => <option key={`${field.source}:${field.fieldId}`} value={`${field.source}:${field.fieldId}`}>{field.label}{field.custom ? " (custom)" : ""}</option>)}
            </select>
          </label>
          <label className="space-y-1 text-xs">
            <span>Default (when empty or hidden)</span>
            <Input value={variable.default ?? ""} maxLength={500} onChange={(event) => set(index, { default: event.target.value || null })} />
          </label>
          <div className="flex items-end justify-between gap-2">
            <label className="flex items-center gap-1 text-xs">
              <input type="checkbox" checked={variable.required} onChange={(event) => set(index, { required: event.target.checked })} />
              Required
            </label>
            <Button type="button" variant="ghost" size="xs" onClick={() => onChange(variables.filter((_, i) => i !== index))}><Trash2 /> Remove</Button>
          </div>
        </fieldset>
      ))}
      <Button
        type="button"
        variant="outline"
        size="xs"
        disabled={!fields.length || variables.length >= 100}
        onClick={() => {
          const field = fields[0];
          const base = field.fieldId.replace(/^(lead|opp|owner|tenant)_/, "").toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^[^a-z]+/, "") || "field";
          let key = base;
          for (let n = 2; variables.some((variable) => variable.key === key); n += 1) key = `${base}_${n}`;
          onChange([...variables, { key, source: field.source, fieldId: field.fieldId, required: false }]);
        }}
      >
        <Plus /> Add a variable
      </Button>
      <p className="text-xs text-muted-foreground">Only fields you can read are listed. Use a variable in text as {"{{key}}"}.</p>
    </div>
  );
}

export function TemplateBuilder({ initial, newEditorType = "blocks" }: { initial: TemplateVersionView | null; newEditorType?: Exclude<TemplateEditorKind, "plain"> }) {
  const router = useRouter();
  const [version, setVersion] = useState<TemplateVersionView | null>(initial);
  const [draft, setDraft] = useState<BuilderDraft>(() => draftFromVersion(initial, newEditorType));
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
  const previewSeq = useRef(0);

  useEffect(() => {
    apiFetch<FieldOption[]>("/communications/templates/variables").then(setFields, () => setFields([]));
  }, []);

  const change = useCallback((patch: Partial<BuilderDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setDirty(true);
  }, []);
  const changeDesign = useCallback((update: (doc: BlockDocument) => BlockDocument) => {
    setDraft((current) => (current.design ? { ...current, design: update(current.design) } : current));
    setDirty(true);
  }, []);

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
        setPreviewError(found.length ? "Fix the problems listed to update the preview." : ((error as Error)?.message ?? "The preview couldn't be rendered."));
      } finally {
        if (seq === previewSeq.current) setPreviewLoading(false);
      }
    }, 1000); // ≤ 60 previews a minute, the server's per-user preview limit
    return () => clearTimeout(timer);
  }, [payload, loadImages]);

  const save = async () => {
    if (!draft.name.trim()) {
      setIssues([{ code: "NAME_REQUIRED", location: "name", message: "Give the template a name." }]);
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
      setWarnings(result.warnings ?? []);
      toast.success(version && !version.editable ? `Saved as version ${result.template.version}` : "Template saved");
      if (!version || result.template.id !== version.id) router.replace(`${TEMPLATES_PATH}/${encodeURIComponent(result.template.id)}`);
    } catch (error) {
      const found = issuesOf(error);
      setIssues(found);
      if (!found.length) toast.error((error as Error)?.message ?? "The template couldn't be saved");
    } finally {
      setSaving(false);
    }
  };

  const selected = draft.design?.blocks.find((block) => block.id === selectedId) ?? null;
  const frozen = !!version && !version.editable;

  return (
    <div className="space-y-4" data-testid="template-builder">
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
        <label className="space-y-1 text-sm">
          <span className="font-medium">Name</span>
          <Input value={draft.name} maxLength={120} disabled={!!version} onChange={(event) => change({ name: event.target.value })} />
        </label>
        <label className="space-y-1 text-sm xl:col-span-2">
          <span className="font-medium">Subject</span>
          <Input value={draft.subject} maxLength={300} onChange={(event) => change({ subject: event.target.value.replace(/[\r\n]+/g, " ") })} />
        </label>
        <label className="space-y-1 text-sm">
          <span className="font-medium">Purpose</span>
          <select
            className="h-10 w-full rounded-md border border-input bg-card px-2 text-sm"
            value={draft.purpose}
            onChange={(event) => {
              const purpose = event.target.value as TemplatePurposeKind;
              change({ purpose, ...(draft.design && purpose === "MARKETING" ? { design: setFooter(draft.design, true, defaultIdSource) } : {}) });
            }}
          >
            {(Object.keys(PURPOSE_LABELS) as TemplatePurposeKind[]).map((purpose) => <option key={purpose} value={purpose}>{PURPOSE_LABELS[purpose]}</option>)}
          </select>
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span>{EDITOR_LABELS[draft.editorType]}</span>
        {version ? <span>· Version {version.version} · {version.approvalStatus.toLowerCase().replace(/_/g, " ")}</span> : <span>· New template</span>}
        {frozen ? <span className="text-amber-700 dark:text-amber-400">· This version is frozen; saving creates a new version.</span> : null}
        {dirty ? <span>· Unsaved changes</span> : null}
        {version?.sendBlockers.length ? <span>· Not ready: {version.sendBlockers.join(", ").toLowerCase().replace(/_/g, " ")}</span> : null}
        <Button type="button" size="sm" className="ml-auto" onClick={save} disabled={saving || (!dirty && !!version)}>
          <Save /> {saving ? "Saving…" : frozen ? "Save as new version" : "Save"}
        </Button>
      </div>
      {issues.length ? (
        <div role="alert" className="rounded-xl border border-destructive/40 bg-destructive/5 p-3">
          <p className="text-sm font-medium text-destructive">Fix these before saving:</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-destructive">
            {issues.slice(0, 30).map((issue, index) => <li key={`${issue.code}-${index}`}>{issueText(issue)}</li>)}
          </ul>
        </div>
      ) : null}
      {warnings.length ? (
        <ul className="space-y-0.5 text-xs text-amber-700 dark:text-amber-400" aria-label="Warnings">
          {warnings.slice(0, 20).map((warning, index) => <li key={`${warning.code}-${index}`}>{issueText(warning)}</li>)}
        </ul>
      ) : null}

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-6">
          {draft.editorType === "blocks" && draft.design ? (
            <>
              <section aria-labelledby="builder-blocks" className="space-y-2">
                <h2 id="builder-blocks" className="text-base font-semibold">Blocks</h2>
                <BlockCanvas
                  doc={draft.design}
                  selectedId={selectedId}
                  purpose={draft.purpose}
                  actions={{
                    onSelect: setSelectedId,
                    onReorder: (activeId, overId) => changeDesign((doc) => reorderBody(doc, activeId, overId)),
                    onMove: (id, delta) => changeDesign((doc) => moveBlockBy(doc, id, delta)),
                    onDuplicate: (id) => changeDesign((doc) => duplicateInDocument(doc, id)),
                    onDelete: (id) => {
                      changeDesign((doc) => removeBlock(doc, id));
                      if (selectedId === id) setSelectedId(null);
                    },
                    onAdd: (type) => {
                      const block = newBlock(type);
                      changeDesign((doc) => insertBlock(doc, block, selectedId));
                      setSelectedId(block.id);
                    },
                    onToggleFooter: (on) => changeDesign((doc) => setFooter(doc, on)),
                  }}
                />
              </section>
              <section aria-labelledby="builder-properties" className="space-y-2">
                <h2 id="builder-properties" className="text-base font-semibold">{selected ? `${blockTypeLabel(selected.type)} settings` : "Email settings"}</h2>
                {selected ? (
                  <BlockProperties key={selected.id} block={selected} variables={draft.variables} purpose={draft.purpose} onChange={(next) => changeDesign((doc) => updateBlock(doc, selected.id, () => next as typeof selected))} />
                ) : (
                  <DocumentSettings settings={draft.design.settings} onChange={(settings) => changeDesign((doc) => ({ ...doc, settings }))} />
                )}
                {selected ? <Button type="button" variant="link" size="xs" onClick={() => setSelectedId(null)}>Back to email settings</Button> : null}
              </section>
            </>
          ) : null}
          {draft.editorType === "rich_text" && draft.richText ? (
            <section aria-labelledby="builder-rich" className="space-y-2">
              <h2 id="builder-rich" className="text-base font-semibold">Message</h2>
              <RichTextEditor label="Message" value={draft.richText.doc} variables={draft.variables} onChange={(doc) => change({ richText: { schemaVersion: 1, type: "rich_text", doc } })} />
              {draft.purpose === "MARKETING" ? <p className="text-xs text-muted-foreground">The unsubscribe link and postal address are added below the message.</p> : null}
            </section>
          ) : null}
          {draft.editorType === "custom_html" ? (
            <section aria-labelledby="builder-html" className="space-y-3">
              <h2 id="builder-html" className="text-base font-semibold">Custom HTML</h2>
              <p className="text-xs text-muted-foreground">
                The HTML is sanitized on the server when you save and again when it is sent: scripts, forms, frames, event handlers, unsafe links and styles are removed. Images must use https addresses.
                {draft.purpose === "MARKETING" ? " Marketing email must contain a link to {{system.unsubscribe_url}} and {{system.postal_address}}." : ""}
              </p>
              <label className="block space-y-1 text-sm">
                <span className="font-medium">HTML</span>
                <Textarea value={draft.htmlBody} rows={16} className="font-mono text-xs" onChange={(event) => change({ htmlBody: event.target.value })} />
              </label>
              <label className="block space-y-1 text-sm">
                <span className="font-medium">Plain-text version</span>
                <Textarea value={draft.textBody} rows={6} onChange={(event) => change({ textBody: event.target.value })} />
              </label>
            </section>
          ) : null}
          <section aria-labelledby="builder-variables" className="space-y-2">
            <h2 id="builder-variables" className="text-base font-semibold">Variables</h2>
            <VariablesPanel variables={draft.variables} fields={fields} onChange={(variables) => change({ variables })} />
          </section>
        </div>
        <section aria-labelledby="builder-preview" className="min-w-0 space-y-2 xl:sticky xl:top-4 xl:self-start">
          <h2 id="builder-preview" className="text-base font-semibold">Preview</h2>
          <EmailPreview preview={preview} loading={previewLoading} loadImages={loadImages} onLoadImagesChange={setLoadImages} error={previewError} />
        </section>
      </div>
    </div>
  );
}
