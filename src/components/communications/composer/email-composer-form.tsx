"use client";

import { useId } from "react";
import { Info } from "lucide-react";
import type { RichTextDoc } from "@/lib/communication-templates/block-document";
// Loaded when the composer is opened: the editor is the heaviest part of a record page (rich-text-editor-lazy).
import { RichTextEditor } from "@/components/communications/templates/builder/rich-text-editor-lazy";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  AUTOMATIC_SENDER,
  NO_TEMPLATE,
  type ComposerPreview,
  type EmailComposerContext,
  type TemplateRender,
} from "@/components/communications/composer/types";

// Record email composer (piece 2): the form inside the dialog. Presentational: the dialog owns the
// state and the requests. To is the record's own address (read-only); From lists only the senders
// this person may use (Communications route) or names the workspace's default sender (legacy route);
// Template lists one-to-one templates only (never marketing). A simple template fills Subject and Body,
// which stay editable; a designed template is shown read-only and sent exactly as designed.

export type EmailComposerFormProps = {
  context: EmailComposerContext;
  senderId: string;
  onSenderChange: (value: string) => void;
  templateId: string;
  onTemplateChange: (value: string) => void;
  templateLoading?: boolean;
  subject: string;
  onSubjectChange: (value: string) => void;
  doc: RichTextDoc;
  editorKey: number;
  onDocChange: (doc: RichTextDoc) => void;
  designed: Extract<TemplateRender, { kind: "DESIGNED" }> | null;
  unfilled: string[];
  preview: ComposerPreview | null;
  previewLoading?: boolean;
  error?: string | null;
};

function PreviewFrame({ title, html }: { title: string; html: string }) {
  return (
    <iframe
      title={title}
      sandbox=""
      srcDoc={html}
      referrerPolicy="no-referrer"
      loading="lazy"
      className="block h-80 w-full min-w-0 rounded-lg border bg-white"
    />
  );
}

export function EmailComposerForm(props: EmailComposerFormProps) {
  const { context, designed } = props;
  const ids = { to: useId(), from: useId(), template: useId(), subject: useId(), body: useId(), note: useId() };
  const editable = context.templates.filter((template) => template.kind === "EDITABLE");
  const designedTemplates = context.templates.filter((template) => template.kind === "DESIGNED");
  const from = context.from;
  return (
    <div className="grid min-w-0 gap-4" data-composer-mode={designed ? "designed" : "edit"}>
      {context.blocked ? <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-2 text-sm text-destructive" data-composer-blocked={context.blocked.code}>{context.blocked.message}</p> : null}
      {props.error ? <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-2 text-sm text-destructive">{props.error}</p> : null}

      <div className="grid min-w-0 gap-1.5">
        <Label htmlFor={ids.to}>To</Label>
        <Input id={ids.to} value={context.recipient ?? ""} readOnly aria-readonly="true" className="bg-muted/50" />
      </div>

      <div className="grid min-w-0 gap-1.5">
        <Label htmlFor={ids.from}>From</Label>
        {from.mode === "PICK" ? (
          from.senders.length ? (
            <Select value={props.senderId || AUTOMATIC_SENDER} onValueChange={(value) => props.onSenderChange(value === AUTOMATIC_SENDER ? "" : value)}>
              <SelectTrigger id={ids.from} className="w-full min-w-0"><SelectValue placeholder="Choose a sender" /></SelectTrigger>
              <SelectContent>
                {from.defaultSenderId ? null : <SelectItem value={AUTOMATIC_SENDER}>Choose automatically (workspace rules)</SelectItem>}
                {from.senders.map((sender) => (
                  <SelectItem key={sender.id} value={sender.id}>
                    <span className="truncate">{sender.name} &lt;{sender.address}&gt;{sender.id === from.defaultSenderId ? " (default)" : ""}</span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <p id={ids.from} className="text-sm text-muted-foreground">No sender is set up for you. The workspace&apos;s sending rules choose one; if none applies, the email can&apos;t be sent. An admin can give you a sender in Settings.</p>
          )
        ) : from.mode === "WORKSPACE_DEFAULT" ? (
          <p id={ids.from} className="break-all text-sm">{from.address ? `${from.name ? `${from.name} ` : ""}<${from.address}>` : "The workspace's default sender"}</p>
        ) : (
          <p id={ids.from} className="text-sm text-muted-foreground">{from.message}</p>
        )}
      </div>

      <div className="grid min-w-0 gap-1.5">
        <Label htmlFor={ids.template}>Template <span className="font-normal text-muted-foreground">(optional)</span></Label>
        <Select value={props.templateId || NO_TEMPLATE} onValueChange={props.onTemplateChange} disabled={props.templateLoading || context.templates.length === 0}>
          <SelectTrigger id={ids.template} className="w-full min-w-0" aria-busy={props.templateLoading || undefined}>
            <SelectValue placeholder={context.templates.length ? "No template" : "No templates available"} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={NO_TEMPLATE}>No template</SelectItem>
            {editable.length ? (
              <SelectGroup>
                <SelectLabel>Editable</SelectLabel>
                {editable.map((template) => <SelectItem key={template.id} value={template.id}>{template.name}{template.locale ? ` (${template.locale})` : ""}</SelectItem>)}
              </SelectGroup>
            ) : null}
            {designedTemplates.length ? (
              <SelectGroup>
                <SelectLabel>Designed (sent as is)</SelectLabel>
                {designedTemplates.map((template) => <SelectItem key={template.id} value={template.id}>{template.name}{template.locale ? ` (${template.locale})` : ""}</SelectItem>)}
              </SelectGroup>
            ) : null}
          </SelectContent>
        </Select>
        {props.templateLoading ? <p role="status" className="text-xs text-muted-foreground">Loading the template…</p> : null}
        {props.unfilled.length ? (
          <p role="status" className="text-xs text-status-warning-foreground">No value for {props.unfilled.join(", ")}: check the text before sending.</p>
        ) : null}
      </div>

      {designed ? (
        <div className="grid min-w-0 gap-3" data-designed-template={designed.templateId}>
          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor={ids.subject}>Subject</Label>
            <Input id={ids.subject} value={designed.subject} readOnly aria-readonly="true" className="bg-muted/50" />
          </div>
          <p id={ids.note} className="flex items-start gap-1.5 text-xs text-muted-foreground">
            <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            A designed template is sent exactly as designed, with this person&apos;s details filled in. It can&apos;t be edited here.
          </p>
          {designed.masked.length ? <p className="text-xs text-muted-foreground">Hidden from you, shown as •••: {designed.masked.join(", ")}</p> : null}
          {designed.missing.length ? <p className="text-xs text-destructive">Required but empty (the send would fail): {designed.missing.join(", ")}</p> : null}
          {designed.previewHtml ? <PreviewFrame title="Template preview" html={designed.previewHtml} /> : <p className="text-sm text-muted-foreground">No preview is available for this template.</p>}
        </div>
      ) : (
        <>
          <div className="grid min-w-0 gap-1.5">
            <Label htmlFor={ids.subject}>Subject</Label>
            <Input id={ids.subject} value={props.subject} onChange={(event) => props.onSubjectChange(event.target.value)} maxLength={300} required aria-required="true" />
          </div>
          <div className="grid min-w-0 gap-1.5">
            <span id={ids.body} className="text-sm font-medium leading-none">Message</span>
            <div className="min-w-0 [&_.ProseMirror]:min-h-40 [&_.ProseMirror]:break-words" aria-labelledby={ids.body} role="group">
              <RichTextEditor key={props.editorKey} value={props.doc} onChange={props.onDocChange} variables={[]} label="Message" allowHeadings={false} linkTracking={false} />
            </div>
            {!context.html ? (
              <p className="text-xs text-muted-foreground">This workspace sends plain-text email: formatting is turned into plain text (links show their address).</p>
            ) : null}
          </div>
          {props.previewLoading ? <p role="status" className="text-xs text-muted-foreground">Rendering the preview…</p> : null}
          {props.preview ? (
            <section aria-label="Preview" className="grid min-w-0 gap-2 rounded-lg border bg-muted/30 p-3">
              <p className="break-words text-sm"><span className="text-muted-foreground">Subject: </span>{props.preview.subject}</p>
              {props.preview.previewHtml ? (
                <PreviewFrame title="Email preview" html={props.preview.previewHtml} />
              ) : (
                <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg border bg-background p-3 font-sans text-sm">{props.preview.text}</pre>
              )}
            </section>
          ) : null}
        </>
      )}

      {context.approvalRequired ? (
        <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
          <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          This workspace needs an admin to approve one-off emails: yours goes out once it&apos;s approved.
        </p>
      ) : null}
    </div>
  );
}
