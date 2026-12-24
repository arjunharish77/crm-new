"use client";

import { useAuth } from "@/providers/auth-provider";
import { WorkspaceBrandingEditor } from "@/components/brand/workspace-branding-editor";

export default function WorkspaceBrandingPage() {
  const { user } = useAuth();
  const canEdit = user?.isTenantAdmin === true;
  const scope = `${user?.id ?? ""}:${user?.tenantId ?? ""}`;
  return <WorkspaceBrandingEditor key={scope} allowed={canEdit} />;
}
