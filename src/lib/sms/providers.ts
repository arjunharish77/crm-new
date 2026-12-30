// The SMS companies the CRM can connect to by name, and what each one needs. Read by the settings screen and
// by the server (src/lib/server/sms/), so both ask for the same things. No secrets and no server imports here.
//
// MSG91, Plivo and Twilio were written from their public documentation. Not tried with a real account yet.

export const SMS_CONNECTORS = ["MSG91", "PLIVO", "TWILIO"] as const;
export type SmsConnectorType = (typeof SMS_CONNECTORS)[number];

export type SmsField = {
  key: string;
  label: string;
  /** Kept sealed and never shown again. */
  secret?: true;
  optional?: true;
  hint?: string;
  placeholder?: string;
  /** What a filled-in value must look like, and what to say when it doesn't. */
  pattern: RegExp;
  problem: string;
};

const DLT_ENTITY: SmsField = {
  key: "dltEntityId", label: "DLT entity ID", optional: true, pattern: /^\d{6,30}$/, problem: "The DLT entity ID has digits only.",
  hint: "The ID of your organisation on the DLT portal, for SMS to India.",
};

export const SMS_PROVIDERS: Record<SmsConnectorType, { label: string; fields: SmsField[]; note: string; reports: string }> = {
  MSG91: {
    label: "MSG91",
    fields: [
      { key: "senderId", label: "Sender ID", pattern: /^[A-Za-z0-9]{3,15}$/, problem: "The sender ID has letters and digits only, 3 to 15 of them.", placeholder: "CAMPUS", hint: "Your header, as it is approved on the DLT portal." },
      { ...DLT_ENTITY, hint: "The ID of your organisation on the DLT portal. Enter it in your MSG91 account too: MSG91 reads it from there." },
      { key: "authKey", label: "Auth key", secret: true, pattern: /^[A-Za-z0-9_-]{10,200}$/, problem: "This doesn't look like an MSG91 auth key." },
    ],
    note: "For India, add the DLT template ID to each text under Templates.",
    reports: "In MSG91, open SMS, then Webhook (New), choose “On report received” and paste this address there.",
  },
  PLIVO: {
    label: "Plivo",
    fields: [
      { key: "senderId", label: "Sender ID or number", pattern: /^(\+?\d{3,15}|(?=.*[A-Za-z])[A-Za-z0-9 ]{1,11})$/, problem: "Enter a Plivo number with its country code, or a sender ID of at most 11 letters and digits." },
      { key: "authId", label: "Auth ID", pattern: /^[A-Za-z0-9]{10,40}$/, problem: "This doesn't look like a Plivo Auth ID." },
      { key: "authToken", label: "Auth token", secret: true, pattern: /^\S{10,200}$/, problem: "This doesn't look like a Plivo auth token." },
    ],
    note: "Plivo sends SMS to India over its international route, without DLT IDs and often from another number than yours.",
    reports: "Delivery reports come by themselves. To block numbers that reply STOP, paste this address in Plivo as the message address of your number.",
  },
  TWILIO: {
    label: "Twilio",
    fields: [
      { key: "senderId", label: "Sender ID, number or messaging service", pattern: /^(\+?\d{3,15}|MG[0-9a-fA-F]{32}|(?=.*[A-Za-z])[A-Za-z0-9 ]{1,11})$/, problem: "Enter a Twilio number with its country code, a sender ID of at most 11 letters and digits, or a messaging service SID that starts with MG." },
      { key: "accountSid", label: "Account SID", pattern: /^AC[0-9a-fA-F]{32}$/, problem: "The account SID starts with AC and has 34 characters." },
      { key: "authToken", label: "Auth token", secret: true, pattern: /^\S{10,200}$/, problem: "This doesn't look like a Twilio auth token." },
    ],
    note: "For India, register your DLT sender with Twilio first. Twilio doesn't ask for DLT IDs with each SMS.",
    reports: "Delivery reports come by themselves. To block numbers that reply STOP, paste this address in Twilio as the incoming message address of your number.",
  },
};

export function isSmsConnector(type: unknown): type is SmsConnectorType {
  return SMS_CONNECTORS.includes(type as SmsConnectorType);
}

/** Only these get DLT ids from the CRM with each SMS; Plivo and Twilio have no place for them. */
export const usesDltIds = (providerType: string) => providerType === "MSG91" || providerType === "GENERIC_HTTP";

const text = (value: unknown) => (typeof value === "string" || typeof value === "number" ? String(value).trim() : "");

/** The connector's own settings out of what was sent: known keys only, trimmed, secrets never among them. */
export function cleanSmsConfig(type: SmsConnectorType, config: Record<string, unknown> | null | undefined): Record<string, string> {
  return Object.fromEntries(SMS_PROVIDERS[type].fields.filter((field) => !field.secret).map((field) => [field.key, text(config?.[field.key])]).filter(([, value]) => value));
}

/**
 * The first thing missing or wrong, in words, or null. A secret's value is never part of the sentence.
 * `savedSecrets`: on the screen, a saved provider's secrets are there but not known.
 */
export function smsConfigProblem(type: SmsConnectorType, config: Record<string, unknown> | null | undefined, secrets: Record<string, unknown> | null | undefined, savedSecrets = false): string | null {
  for (const field of SMS_PROVIDERS[type].fields) {
    const value = text((field.secret ? secrets : config)?.[field.key]);
    if (!value) {
      if (field.optional || (field.secret && savedSecrets)) continue;
      return `Fill in ${field.label}.`;
    }
    if (!field.pattern.test(value)) return field.problem;
  }
  return null;
}
