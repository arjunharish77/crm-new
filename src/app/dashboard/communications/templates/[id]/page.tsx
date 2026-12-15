"use client";

import { useCallback, useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { EmptyState } from "@/components/common/empty-state";
import { TemplateBuilder } from "@/components/communications/templates/builder/template-builder";
import { TEMPLATES_PATH, type TemplateVersionView } from "@/components/communications/templates/builder/types";

// Communications P3 WP-3C: edit one email template version in the builder.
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
  if (!version) return <div className="min-w-0 space-y-4">{header}<p className="text-sm text-muted-foreground">Loading…</p></div>;
  if (version.editorType === "plain") {
    return (
      <div className="min-w-0 space-y-4">
        {header}
        <EmptyState variant="inline" title="This is a plain-text template" description="Plain-text templates are edited in Settings › Email, SMS & WhatsApp." />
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
