"use client";

import { useState } from "react";
import { toast } from "sonner";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { templateTitle } from "@/components/whatsapp/chat-composer";
import { apiFetch } from "@/lib/api";
import { TemplateBlanks } from "./template-blanks";
import type { AdminTemplate } from "./types";

/** What fills each blank. The person sending sees the result and can still change it. */
export function TemplateDialog({ template, onClose, onSaved }: { template: AdminTemplate; onClose: () => void; onSaved: (template: AdminTemplate) => void }) {
    const [variables, setVariables] = useState(template.variables);
    const [saving, setSaving] = useState(false);
    const emptyText = Object.values(variables).some((variable) => variable.source === "text" && !variable.value?.trim());
    const save = async () => {
        setSaving(true);
        try {
            onSaved(await apiFetch<AdminTemplate>(`/communications/whatsapp/templates/${template.id}`, { method: "PATCH", body: JSON.stringify({ variables }) }));
            toast.success("Template saved");
        } catch (error) {
            toast.error((error as Error)?.message || "The template couldn't be saved");
        } finally {
            setSaving(false);
        }
    };
    return (
        <StandardDialog
            open onClose={onClose} title={templateTitle(template.name)} subtitle="Choose what fills each blank. People see the filled message before they send it."
            actions={<><Button variant="outline" onClick={onClose}>Cancel</Button><Button disabled={saving || emptyText} onClick={() => void save()}>{saving ? "Saving…" : "Save"}</Button></>}
        >
            <TemplateBlanks template={template} variables={variables} onChange={setVariables} ask="The sender types it" />
        </StandardDialog>
    );
}
