"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { Section } from "@/components/common/section";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { TemplateList } from "@/components/communications/templates/builder/template-list";
import { TEMPLATES_PATH, type TemplateVersionView } from "@/components/communications/templates/builder/types";

// Communications › Templates (Communications P3 WP-3C builder; moved from Settings › Messaging & AI ›
// Email templates by WP-3O, P3-Q17; the old addresses redirect). The email template list and the entry to
// the builder. Plain-text and SMS/WhatsApp templates keep their existing editor in Settings › "Email, SMS &
// WhatsApp".

type SystemTemplate = { id: string; name: string; description: string | null; purpose: string; editorType: string };

export default function EmailTemplatesPage() {
  const router = useRouter();
  const [templates, setTemplates] = useState<TemplateVersionView[] | null>(null);
  const [starters, setStarters] = useState<SystemTemplate[]>([]);
  const [failed, setFailed] = useState(false);
  // Outside Settings' admin-only layout since WP-3O: the catalogue API is for workspace admins.
  const [forbidden, setForbidden] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const [list, system] = await Promise.all([
        apiFetch<TemplateVersionView[]>("/communications/templates?view=catalogue&channel=EMAIL"),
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
    const name = `${starter.name} ${new Date().toISOString().slice(0, 10)}`;
    try {
      const result = await apiFetch<{ template: TemplateVersionView }>(`/communications/templates/system/${encodeURIComponent(starter.id)}/clone`, { method: "POST", body: JSON.stringify({ name }) });
      toast.success("Starter copied");
      router.push(`${TEMPLATES_PATH}/${encodeURIComponent(result.template.id)}`);
    } catch (error) {
      toast.error((error as Error)?.message ?? "The starter couldn't be copied");
    }
  };

  const header = <PageHeader title="Email templates" description="Design emails with drag-and-drop blocks, rich text or custom HTML. Previews are rendered safely on the server." />;
  if (forbidden) return <div className="min-w-0 space-y-4">{header}<ErrorState kind="permission" title="Only workspace admins can manage email templates" /></div>;
  if (failed) return <div className="min-w-0 space-y-4">{header}<ErrorState title="Email templates couldn't be loaded" onRetry={load} /></div>;
  return (
    <div className="min-w-0 space-y-4">
      {header}
      <Section title="New template" layout="split" description="Pick how you want to write it. You can't switch editors later; create another template instead.">
        <div className="flex flex-wrap gap-2">
          <Button asChild><Link href={`${TEMPLATES_PATH}/new?type=blocks`}>Drag-and-drop</Link></Button>
          <Button asChild variant="outline"><Link href={`${TEMPLATES_PATH}/new?type=rich_text`}>Rich text</Link></Button>
          <Button asChild variant="outline"><Link href={`${TEMPLATES_PATH}/new?type=custom_html`}>Custom HTML</Link></Button>
        </div>
        {starters.length ? (
          <ul className="space-y-1" aria-label="Starter templates">
            {starters.map((starter) => (
              <li key={starter.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-sm">
                <span className="min-w-0"><span className="font-medium">{starter.name}</span>{starter.description ? <span className="block text-xs text-muted-foreground">{starter.description}</span> : null}</span>
                <Button type="button" size="xs" variant="outline" onClick={() => clone(starter)}>Copy</Button>
              </li>
            ))}
          </ul>
        ) : null}
      </Section>
      <Section title="Your email templates" layout="stacked">
        {templates ? <TemplateList templates={templates} /> : <p className="text-sm text-muted-foreground">Loading…</p>}
      </Section>
    </div>
  );
}
