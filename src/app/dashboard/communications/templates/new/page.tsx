import { PageHeader } from "@/components/layout/page-header";
import { TemplateBuilder } from "@/components/communications/templates/builder/template-builder";
import { TEMPLATES_PATH } from "@/components/communications/templates/builder/types";

// Communications P3 WP-3C: a new email template in the builder (?type=blocks|rich_text|custom_html).
const TYPES = ["blocks", "rich_text", "custom_html"] as const;

export default async function NewEmailTemplatePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  const requested = typeof params.type === "string" ? params.type : "blocks";
  const type = (TYPES as readonly string[]).includes(requested) ? (requested as (typeof TYPES)[number]) : "blocks";
  return (
    <div className="min-w-0 space-y-4">
      <PageHeader title="New email template" backHref={TEMPLATES_PATH} backLabel="Email templates" />
      <TemplateBuilder initial={null} newEditorType={type} />
    </div>
  );
}
