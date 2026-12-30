"use client";

import { usesDltIds } from "@/lib/sms/providers";
import { msg91Name, smsFields, type SmsTemplateSettings } from "@/lib/sms/template-settings";
import { FieldInput, type CommunicationProvider, type CommunicationTemplate } from "./integrations-shared";

// The ids an SMS template has outside the CRM: on the DLT portal (India) and, for MSG91, in MSG91. Kept in
// the template's metadata (src/lib/sms/template-settings.ts); the server finds them again when it sends.
export function SmsTemplateFields({ template, providers, onChange }: {
  template: CommunicationTemplate;
  providers: CommunicationProvider[];
  onChange: (template: CommunicationTemplate) => void;
}) {
  const settings = (template.metadata?.sms ?? {}) as SmsTemplateSettings;
  const set = (patch: SmsTemplateSettings) => onChange({ ...template, metadata: { ...template.metadata, sms: { ...settings, ...patch } } });
  const active = providers.filter((provider) => provider.channel === "SMS" && provider.isActive);
  const idIsSent = !active.length || active.some((provider) => usesDltIds(provider.providerType));
  const withMsg91 = !!settings.msg91TemplateId || active.some((provider) => provider.providerType === "MSG91");
  const fields = withMsg91 && settings.msg91TemplateId ? smsFields(template.body) : [];
  return (
    <div className="min-w-0 space-y-3" data-sms-template-ids>
      <div className="grid gap-3 sm:grid-cols-2">
        <FieldInput label="DLT template ID" value={settings.dltTemplateId ?? ""} onChange={(value) => set({ dltTemplateId: value.trim() })}
          hint={idIsSent ? "For SMS to India. You get it when the text is approved on the DLT portal." : "Your SMS provider doesn't ask for this ID with each SMS."} />
        {withMsg91 ? (
          <FieldInput label="MSG91 template ID" value={settings.msg91TemplateId ?? ""} onChange={(value) => set({ msg91TemplateId: value.trim() })}
            hint="Copy it from the template in MSG91. The text there must be the same as here." />
        ) : null}
      </div>
      {idIsSent && !settings.dltTemplateId ? <p className="text-xs text-amber-700 dark:text-amber-400">There is no DLT template ID. You can still save and send, but phone companies in India usually refuse an SMS without one.</p> : null}
      {fields.length ? (
        <fieldset className="min-w-0 space-y-2">
          <legend className="text-sm font-medium">Names in MSG91</legend>
          <p className="text-xs text-muted-foreground">Type what stands between ## and ## in MSG91 for each field. Capital letters count.</p>
          <div className="grid gap-3 sm:grid-cols-2">
            {fields.map((field) => (
              <FieldInput key={field} label={`{{${field}}}`} value={settings.msg91Variables?.[field] ?? ""} placeholder={msg91Name({}, field)}
                onChange={(value) => set({ msg91Variables: { ...settings.msg91Variables, [field]: value.trim() } })} />
            ))}
          </div>
        </fieldset>
      ) : null}
    </div>
  );
}
