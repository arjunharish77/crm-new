"use client";

import { ErrorState } from "@/components/common/error-state";
import { PageSkeleton } from "@/components/common/skeletons";
import { TemplateBuilder } from "@/components/communications/templates/builder/template-builder";
import type { TemplateEditorKind } from "@/components/communications/templates/builder/types";
import { useAuth } from "@/providers/auth-provider";

// The builder for a new template, for workspace admins only (the API checks again). Everyone else
// gets the same notice as on the template list instead of a form that can't be saved.
export function NewTemplate({ type }: { type: Exclude<TemplateEditorKind, "plain"> }) {
  const { user, isLoading } = useAuth();
  if (isLoading) return <PageSkeleton hasHeader={false} cardCount={2} />;
  if (!user?.isTenantAdmin && !user?.isPlatformAdmin) return <ErrorState kind="permission" title="Only workspace admins can manage email templates" />;
  return <TemplateBuilder initial={null} newEditorType={type} />;
}
