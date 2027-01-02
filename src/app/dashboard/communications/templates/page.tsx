"use client";

import { useCallback, useEffect, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { useRouter } from "next/navigation";
import { Blocks, Code2, Type } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { Section } from "@/components/common/section";
import { ErrorState } from "@/components/common/error-state";
import { TableSkeleton } from "@/components/common/skeletons";
import { useAskText, useConfirm } from "@/components/common/dialogs-provider";
import { Button } from "@/components/ui/button";
import { TemplateList } from "@/components/communications/templates/builder/template-list";
import { askAndRenameTemplate, templateNameError } from "@/components/communications/templates/builder/rename";
import { contentPayload, draftFromVersion } from "@/components/communications/templates/builder/draft";
import { TEMPLATES_PATH, type TemplateVersionView } from "@/components/communications/templates/builder/types";
import { EmailSetupStrip } from "@/components/communications/setup/email-setup-strip";

// Communications › Templates (Communications P3 WP-3C builder; moved from Settings › Messaging & AI ›
// Email templates by WP-3O, P3-Q17; the old addresses redirect). The email template list and the entry to
// the builder. Plain-text and SMS/WhatsApp templates keep their existing editor in Settings › "Email, SMS &
// WhatsApp".
// UI audit TL-01/TL-03/TB-14/TB-22: editor-choice cards, a name dialog when copying a starter, list
// search and row actions (duplicate under a new name, archive / restore), skeleton while loading.

type SystemTemplate = { id: string; name: string; description: string | null; purpose: string; editorType: string };

const EDITORS = [
  { type: "blocks", label: "Drag-and-drop", description: "Build from blocks: headings, images, buttons, columns. Best for newsletters and offers.", icon: Blocks },
  { type: "rich_text", label: "Rich text", description: "Write it like a letter, with bold, lists and links. Best for short personal emails.", icon: Type },
  { type: "custom_html", label: "Custom HTML", description: "Paste your own HTML. For designers; unsafe parts are removed.", icon: Code2 },
] as const;

const nameError = templateNameError;

export default function EmailTemplatesPage() {
  const router = useRouter();
  const confirm = useConfirm();
  const askText = useAskText();
  const [templates, setTemplates] = useState<TemplateVersionView[] | null>(null);
  const [starters, setStarters] = useState<SystemTemplate[]>([]);
  const [failed, setFailed] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  // Outside Settings' admin-only layout since WP-3O: the catalogue API is for workspace admins.
  const [forbidden, setForbidden] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const [list, system] = await Promise.all([
        apiFetch<TemplateVersionView[]>("/communications/templates?view=catalogue&channel=EMAIL&includeArchived=true"),
        apiFetch<SystemTemplate[]>("/communications/templates/system").catch(() => []),
      ]);
      setTemplates(list);
      setStarters(system);
    } catch (error) {
      if ((error as { status?: number })?.status === 403) setForbidden(true);
      else setFailed(true);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const clone = async (starter: SystemTemplate) => {
    const name = await askText({ title: `Copy “${starter.name}”`, label: "Template name", confirmLabel: "Copy starter", defaultValue: starter.name, singleLine: true, required: true, validate: nameError });
    if (!name) return;
    try {
      const result = await apiFetch<{ template: TemplateVersionView }>(`/communications/templates/system/${encodeURIComponent(starter.id)}/clone`, { method: "POST", body: JSON.stringify({ name: name.trim() }) });
      toast.success("Starter copied");
      router.push(`${TEMPLATES_PATH}/${encodeURIComponent(result.template.id)}`);
    } catch (error) {
      toast.error((error as Error)?.message ?? "The starter couldn't be copied");
    }
  };

  // TB-22 (owner, 21 Dec 2026, migration 0207): a real rename (every version); Duplicate makes a copy.
  const rename = async (template: TemplateVersionView) => {
    setBusyId(template.id);
    try {
      const name = await askAndRenameTemplate(askText, template);
      if (name) { toast.success(`Renamed to “${name}”`); await load(); }
    } catch (error) {
      toast.error((error as Error)?.message ?? "The template couldn't be renamed");
    } finally {
      setBusyId(null);
    }
  };

  const duplicate = async (template: TemplateVersionView) => {
    if (template.editorType === "plain") return;
    const name = await askText({
      title: `Duplicate “${template.name}”`,
      description: "The copy starts as a new draft (version 1) and needs approval before campaigns can use it. To change only the name, use Rename instead.",
      label: "Name of the copy",
      confirmLabel: "Duplicate",
      defaultValue: `${template.name} (copy)`.slice(0, 120),
      singleLine: true,
      required: true,
      validate: nameError,
    });
    if (!name) return;
    setBusyId(template.id);
    try {
      const draft = draftFromVersion(template);
      const result = await apiFetch<{ template: TemplateVersionView }>("/communications/templates", { method: "POST", body: JSON.stringify({ ...contentPayload(draft), channel: "EMAIL", name: name.trim(), locale: template.locale }) });
      toast.success("Template duplicated");
      router.push(`${TEMPLATES_PATH}/${encodeURIComponent(result.template.id)}`);
    } catch (error) {
      toast.error((error as Error)?.message ?? "The template couldn't be duplicated");
    } finally {
      setBusyId(null);
    }
  };

  const archive = async (template: TemplateVersionView, archived: boolean) => {
    if (archived && !(await confirm({
      title: `Archive “${template.name}”?`,
      description: "Every version is archived. Campaigns can't pick it any more; campaigns already saved keep their version. You can restore it later.",
      confirmLabel: "Archive template",
      destructive: true,
    }))) return;
    setBusyId(template.id);
    try {
      await apiFetch(`/communications/templates/${encodeURIComponent(template.id)}/archive`, { method: "POST", body: JSON.stringify({ archived }) });
      toast.success(archived ? "Template archived" : "Template restored");
      await load();
    } catch (error) {
      toast.error((error as Error)?.message ?? (archived ? "The template couldn't be archived" : "The template couldn't be restored"));
    } finally {
      setBusyId(null);
    }
  };

  const header = <PageHeader title="Email templates" description="Design emails with drag-and-drop blocks, rich text or custom HTML. Campaigns can use a template once a version of it is approved." />;
  if (forbidden) return <div className="min-w-0 space-y-4">{header}<ErrorState kind="permission" title="Only workspace admins can manage email templates" /></div>;
  if (failed) return <div className="min-w-0 space-y-4">{header}<ErrorState title="Email templates couldn't be loaded" onRetry={load} /></div>;
  return (
    <div className="min-w-0 space-y-4">
      {header}
      <EmailSetupStrip next={{ label: "use an approved template in a campaign", href: "/dashboard/communications/campaigns" }} />
      <Section title="New template" layout="split" description="Pick how you want to write it. You can't switch editors later; create another template instead.">
        <ul className="grid gap-2 sm:grid-cols-3" aria-label="Editors">
          {EDITORS.map((editor) => (
            <li key={editor.type}>
              <HoverLink
                href={`${TEMPLATES_PATH}/new?type=${editor.type}`}
                className="flex h-full flex-col gap-1 rounded-xl border bg-card p-3 text-sm hover:border-primary hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="flex items-center gap-2 font-medium"><editor.icon className="size-4 text-primary" aria-hidden />{editor.label}</span>
                <span className="text-xs text-muted-foreground">{editor.description}</span>
              </HoverLink>
            </li>
          ))}
        </ul>
        {starters.length ? (
          <ul className="space-y-1" aria-label="Starter templates">
            {starters.map((starter) => (
              <li key={starter.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-sm">
                <span className="min-w-0"><span className="font-medium">{starter.name}</span>{starter.description ? <span className="block text-xs text-muted-foreground">{starter.description}</span> : null}</span>
                <Button type="button" size="xs" variant="outline" onClick={() => clone(starter)}>Copy…</Button>
              </li>
            ))}
          </ul>
        ) : null}
      </Section>
      <Section title="Your email templates" layout="stacked">
        {templates ? <TemplateList templates={templates} busyId={busyId} actions={{ onRename: rename, onDuplicate: duplicate, onArchive: archive }} /> : <TableSkeleton rows={4} columns={6} />}
      </Section>
    </div>
  );
}
