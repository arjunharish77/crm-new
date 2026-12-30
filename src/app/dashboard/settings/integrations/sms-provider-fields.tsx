"use client";

import { isSmsConnector, smsConfigProblem, SMS_PROVIDERS, type SmsConnectorType } from "@/lib/sms/providers";
import { FieldInput, type CommunicationProvider } from "./integrations-shared";
import { withSecret } from "./provider-config-fields";

// The SMS companies the CRM knows by name (MSG91, Plivo, Twilio), each with its own few fields. What they
// are comes from src/lib/sms/providers.ts, which the server checks a save against. Keys are write-only.

/** The provider's saved keys can only be kept while the company stays the same. */
export function SmsConnectorFields({ type, provider, keysSaved, onChange }: {
  type: SmsConnectorType;
  provider: CommunicationProvider;
  keysSaved: boolean;
  onChange: (provider: CommunicationProvider) => void;
}) {
  const { fields, note } = SMS_PROVIDERS[type];
  const config = provider.publicConfig ?? {};
  return (
    <div className="min-w-0 space-y-3" data-sms-connector={type}>
      <div className="grid gap-3 sm:grid-cols-2">
        {fields.map((field) => field.secret ? (
          <FieldInput key={`${type}-${field.key}`} label={field.label} type="password" value={String(provider.secretConfig?.[field.key] ?? "")}
            placeholder={keysSaved ? "Saved (hidden)" : undefined} hint={keysSaved ? "Leave empty to keep the saved one." : field.hint}
            onChange={(value) => onChange({ ...provider, secretConfig: withSecret(provider.secretConfig, field.key, value.trim()) })} />
        ) : (
          <FieldInput key={`${type}-${field.key}`} label={field.optional ? `${field.label} (optional)` : field.label} value={String(config[field.key] ?? "")} placeholder={field.placeholder} hint={field.hint}
            onChange={(value) => onChange({ ...provider, publicConfig: { ...config, [field.key]: value } })} />
        ))}
      </div>
      <p className="text-xs text-muted-foreground">{note} To try it, save it, then press Send test in an SMS campaign.</p>
    </div>
  );
}

/** What is still missing in the window, in words, or null. Only for the companies known by name. */
export function smsProviderProblem(provider: CommunicationProvider, keysSaved: boolean): string | null {
  return isSmsConnector(provider.providerType) ? smsConfigProblem(provider.providerType, provider.publicConfig, provider.secretConfig, keysSaved) : null;
}
