"use client";

import { useCallback, useRef, useState } from "react";
import { Eye, Send } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import type { RichTextDoc } from "@/lib/communication-templates/block-document";
import { EMPTY_COMPOSER_DOC, composerDocText, isComposerDocEmpty, plainTextToRichTextDoc } from "@/lib/communication-templates/composer-doc";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EditorDismissContext, useEditorDismissGuard, type DismissGuard } from "@/hooks/use-editor-dismiss-guard";
import { EmailComposerForm } from "@/components/communications/composer/email-composer-form";
import type { EmailComposerState } from "@/components/communications/composer/use-email-composer";
import {
  NO_TEMPLATE,
  initialSenderId,
  sendOutcomeMessage,
  type ComposerPreview,
  type SendOutcome,
  type TemplateRender,
} from "@/components/communications/composer/types";

// Record email composer (piece 2, owner-approved 2026-12-16): the dialog. Everything that decides what
// is sent happens on the server: template values are filled in there, the body is sent as the editor's
// structured document (never HTML) and turned into sanitized HTML + plain text there, and the server
// picks the route, checks Do not Email, the sender, credits and approval again.

/** What the window opens with (a case's answer): a subject and plain text, both still to edit. */
export type ComposerStart = { subject: string; text: string };
/** What was sent, for a page that keeps it: the written text, or the name of the designed template. */
export type SentEmail = { outcome: SendOutcome; text: string };

type Designed = Extract<TemplateRender, { kind: "DESIGNED" }>;

export function EmailComposerDialog({ composer, recordLabel, start, onSent }: { composer: EmailComposerState; recordLabel: string; start?: ComposerStart; onSent?: (sent: SentEmail) => void }) {
  const [sending, setSending] = useState(false);
  // The open composer's own guard: it asks before a written message is thrown away.
  const guard = useRef<DismissGuard | null>(null);
  const register = useCallback((next: DismissGuard) => { guard.current = next; return () => { guard.current = null; }; }, []);
  const requestClose = () => { if (!guard.current || guard.current(requestClose)) composer.setOpen(false); };
  return (
    <EditorDismissContext.Provider value={register}>
    <Dialog open={composer.open} onOpenChange={(next) => (next ? composer.setOpen(true) : requestClose())}>
      <DialogContent className="sm:max-w-2xl" aria-busy={sending || undefined}>
        <DialogHeader>
          <DialogTitle>Send email</DialogTitle>
          <DialogDescription className="break-words">One email to {recordLabel}. It&apos;s added to this record&apos;s activity.</DialogDescription>
        </DialogHeader>
        {/* The content unmounts when the dialog closes, so each opening starts a fresh composer. */}
        {composer.context ? <ComposerSession composer={composer} context={composer.context} sending={sending} setSending={setSending} start={start} onSent={onSent} /> : <p role="status" className="text-sm text-muted-foreground">Loading…</p>}
      </DialogContent>
    </Dialog>
    </EditorDismissContext.Provider>
  );
}

function ComposerSession({ composer, context, sending, setSending, start, onSent }: {
  composer: EmailComposerState;
  context: NonNullable<EmailComposerState["context"]>;
  sending: boolean;
  setSending: (value: boolean) => void;
  start?: ComposerStart;
  onSent?: (sent: SentEmail) => void;
}) {
  const confirm = useConfirm();
  const { setOpen, entityType, entityId } = composer;
  const [senderId, setSenderId] = useState(() => initialSenderId(context.from));
  const [templateId, setTemplateId] = useState(NO_TEMPLATE);
  const [templateLoading, setTemplateLoading] = useState(false);
  // What it opened with isn't lost by closing it: the page that gave it still has it.
  const [opened] = useState(() => ({ subject: start?.subject ?? "", doc: start?.text.trim() ? plainTextToRichTextDoc(start.text) : EMPTY_COMPOSER_DOC }));
  const [subject, setSubject] = useState(opened.subject);
  const [doc, setDoc] = useState<RichTextDoc>(opened.doc);
  const [editorKey, setEditorKey] = useState(0);
  const [designed, setDesigned] = useState<Designed | null>(null);
  const [unfilled, setUnfilled] = useState<string[]>([]);
  // The template whose filled-in text is in the editor: the server notes which fields it was filled from.
  const [filledFrom, setFilledFrom] = useState<string | null>(null);
  const [preview, setPreview] = useState<ComposerPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const record = { entityType, entityId };
  const hasContent = !!subject.trim() || !isComposerDocEmpty(doc);
  const changed = subject !== opened.subject || composerDocText(doc) !== composerDocText(opened.doc);
  const canDismiss = useEditorDismissGuard(!designed && hasContent && changed, sending);
  const requestCancel = () => { if (canDismiss(requestCancel)) setOpen(false); };
  const canSend = !context.blocked && !sending && !templateLoading && (designed ? true : !!subject.trim() && !isComposerDocEmpty(doc));

  const changeTemplate = async (value: string) => {
    setError(null);
    setPreview(null);
    if (value === NO_TEMPLATE) {
      setTemplateId(NO_TEMPLATE);
      setDesigned(null);
      setUnfilled([]);
      return;
    }
    if (!designed && hasContent && (changed || !!start?.text.trim())) {
      const ok = await confirm({ title: "Replace your message?", description: "The template's subject and text replace what you've written.", confirmLabel: "Use template" });
      if (!ok) return;
    }
    setTemplateId(value);
    setTemplateLoading(true);
    try {
      const params = new URLSearchParams({ entityType, entityId: String(entityId), templateId: value });
      const rendered = await apiFetch<TemplateRender>(`/communications/compose/email/template?${params.toString()}`);
      if (rendered.kind === "DESIGNED") {
        setDesigned(rendered);
        setUnfilled([]);
      } else {
        setDesigned(null);
        setSubject(rendered.subject);
        setDoc(rendered.body);
        setEditorKey((key) => key + 1);
        setUnfilled(rendered.unfilled);
        setFilledFrom(rendered.templateId);
      }
    } catch (caught: unknown) {
      setTemplateId(NO_TEMPLATE);
      setDesigned(null);
      setError(caught instanceof Error ? caught.message : "The template couldn't be loaded.");
    } finally {
      setTemplateLoading(false);
    }
  };

  const showPreview = async () => {
    setError(null);
    setPreviewLoading(true);
    try {
      setPreview(await apiFetch<ComposerPreview>("/communications/compose/email/preview", { method: "POST", body: JSON.stringify({ ...record, subject, body: doc }) }));
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "The preview couldn't be shown.");
    } finally {
      setPreviewLoading(false);
    }
  };

  const send = async () => {
    if (!canSend) return;
    setSending(true);
    setError(null);
    try {
      const body = designed
        ? { ...record, templateId: designed.templateId, ...(senderId ? { senderId } : {}) }
        : { ...record, subject, body: doc, ...(filledFrom ? { filledFrom } : {}), ...(senderId ? { senderId } : {}) };
      const outcome = await apiFetch<SendOutcome>("/communications/compose/email", { method: "POST", body: JSON.stringify(body) });
      const message = sendOutcomeMessage(outcome);
      if (message.tone === "warning") toast.warning(message.text);
      else toast.success(message.text);
      setOpen(false);
      onSent?.({ outcome, text: designed ? `Template: ${designed.subject}` : composerDocText(doc) });
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : "The email couldn't be sent.");
    } finally {
      setSending(false);
    }
  };

  return (
    <>
      <EmailComposerForm
        context={context}
        senderId={senderId}
        onSenderChange={setSenderId}
        templateId={templateId}
        onTemplateChange={changeTemplate}
        templateLoading={templateLoading}
        subject={subject}
        onSubjectChange={(value) => { setSubject(value); setPreview(null); }}
        doc={doc}
        editorKey={editorKey}
        onDocChange={(next) => { setDoc(next); setPreview(null); }}
        designed={designed}
        unfilled={unfilled}
        preview={preview}
        previewLoading={previewLoading}
        error={error}
      />
      <DialogFooter className="flex-col-reverse gap-2 sm:flex-row">
        <Button type="button" variant="outline" onClick={requestCancel} disabled={sending}>Cancel</Button>
        {!designed ? (
          <Button type="button" variant="outline" onClick={showPreview} disabled={previewLoading || sending || !subject.trim() || isComposerDocEmpty(doc)}>
            <Eye className="size-4" aria-hidden />Preview
          </Button>
        ) : null}
        <Button type="button" onClick={send} disabled={!canSend}>
          <Send className="size-4" aria-hidden />{sending ? "Sending…" : context.approvalRequired ? "Send for approval" : "Send"}
        </Button>
      </DialogFooter>
    </>
  );
}
