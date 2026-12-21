import { apiFetch } from "@/lib/api";
import type { ReasonRequest } from "@/components/common/reason-dialog";

// TB-22 (owner, 21 Dec 2026, migration 0207): rename a template. Every version gets the new name; the
// content, versions and approvals don't change, and campaigns keep their version.
export const templateNameError = (value: string) => (value.trim() ? (value.trim().length > 120 ? "Use 120 characters or fewer." : null) : "Give the template a name.");

type AskText = (request: ReasonRequest) => Promise<string | null>;

/** Asks for the new name and renames; returns the new name, or null when cancelled or unchanged. Throws on a server error. */
export async function askAndRenameTemplate(askText: AskText, template: { id: string; name: string }): Promise<string | null> {
  const name = await askText({
    title: `Rename “${template.name}”`,
    description: "Every version gets the new name. The content, versions and approvals don't change, and campaigns keep using their version.",
    label: "New name",
    confirmLabel: "Rename",
    defaultValue: template.name,
    singleLine: true,
    required: true,
    validate: templateNameError,
  });
  const next = name?.trim();
  if (!next || next === template.name) return null;
  await apiFetch(`/communications/templates/${encodeURIComponent(template.id)}/rename`, { method: "POST", body: JSON.stringify({ name: next }) });
  return next;
}
