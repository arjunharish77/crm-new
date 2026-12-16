"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { EmptyState } from "@/components/common/empty-state";
import { PageSkeleton } from "@/components/common/skeletons";
import { Button } from "@/components/ui/button";
import { TemplateBuilder } from "@/components/communications/templates/builder/template-builder";
import { PLAIN_TEMPLATES_PATH } from "@/components/communications/templates/builder/template-list";
import { TEMPLATES_PATH, type TemplateVersionView } from "@/components/communications/templates/builder/types";

// Communications P3 WP-3C: edit one email template version in the builder. UI audit TB-13/TB-14: a link
// for plain-text templates and a skeleton while loading.
export default function EditEmailTemplatePage() {
  const params = useParams<{ id: string }>();
  const id = String(params?.id ?? "");
  const [version, setVersion] = useState<TemplateVersionView | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  const load = useCallback(async () => {
    setFailed(null);
    try {
      setVersion(await apiFetch<TemplateVersionView>(`/communications/templates/${encodeURIComponent(id)}`));
    } catch (error) {
      setFailed((error as Error)?.message ?? "The template couldn't be loaded");
    }
  }, [id]);
  useEffect(() => { void load(); }, [load]);

  const header = <PageHeader title={version ? version.name : "Email template"} backHref={TEMPLATES_PATH} backLabel="Email templates" />;
  if (failed) return <div className="min-w-0 space-y-4">{header}<ErrorState title={failed} onRetry={load} /></div>;
  if (!version) return <div className="min-w-0 space-y-4">{header}<PageSkeleton hasHeader={false} cardCount={2} /></div>;
  if (version.editorType === "plain") {
    return (
      <div className="min-w-0 space-y-4">
        {header}
        <EmptyState
          variant="inline"
          title="This is a plain-text template"
          description="Plain-text templates are edited in Settings › Integrations › Email, SMS & WhatsApp."
          action={<Button asChild variant="outline" size="sm"><Link href={PLAIN_TEMPLATES_PATH}>Open Email, SMS &amp; WhatsApp</Link></Button>}
        />
      </div>
    );
  }
  return (
    <div className="min-w-0 space-y-4">
      {header}
      <TemplateBuilder key={version.id} initial={version} />
    </div>
  );
}
