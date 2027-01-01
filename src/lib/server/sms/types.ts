import type { SmsConnectorType } from "@/lib/sms/providers";

// One SMS company behind one interface: build the request, read the answer, read a delivery report.
// An adapter does no I/O (index.ts sends). None has been tried with a real account yet.

export type SmsDlt = {
  entityId: string | null;
  templateId: string | null;
  /** MSG91's own template, only when the text matches it: its id and the value of each blank. */
  msg91: { templateId: string; variables: Record<string, string> } | null;
};
export const NO_DLT: SmsDlt = { entityId: null, templateId: null, msg91: null };

export type SmsInput = {
  /** E.164. */
  recipient: string;
  body: string;
  sender: string;
  config: Record<string, any>;
  secrets: Record<string, any>;
  dlt: SmsDlt;
  /** Where the provider reports what happened to this SMS, for the ones told so with each SMS. */
  statusCallback: string | null;
};

export type SmsRequest = { url: string; method: "POST"; headers: Record<string, string>; body: string };

/** Always our own words: a provider's answer can quote the number, the text or a sign-in code. `unclear`: it may have taken the SMS. */
export type SmsProblem = { temporary: boolean; unclear?: true; code: string | null; text: string };
export type SmsAnswer = { providerMessageId: string | null; error: SmsProblem | null };

export type SmsReport = {
  providerMessageId: string | null;
  eventType: "DELIVERED" | "FAILED" | "UNDELIVERED" | "INBOUND";
  /** Kept with the event: the status and why, or the words of a reply. */
  detail: Record<string, string>;
  /** Who wrote, for a reply (E.164 where the provider gives it). */
  from: string | null;
};

export type SignedReport = { url: string; form: URLSearchParams; headers: Headers; secrets: Record<string, any> };

export type SmsAdapter = {
  type: SmsConnectorType;
  request(input: SmsInput): SmsRequest;
  answer(response: { status: number; ok: boolean; text: string }): SmsAnswer;
  /** Null: nothing to keep (still on its way). */
  report(payload: Record<string, unknown>): SmsReport | null;
  /** Only where the provider signs its reports. The secret address is checked for every provider. */
  verify?(report: SignedReport): boolean | Promise<boolean>;
};

export function parseJson(text: string): Record<string, any> | null {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** The provider says "later": it took nothing. */
export const temporaryStatus = (status: number) => status === 408 || status === 429 || status === 503;
/** Any other fault on its side, or a yes we can't read, doesn't say whether the SMS went out. */
export const unclearStatus = (status: number) => status >= 500 || (status >= 200 && status < 300);
export const unclearProblem = (code: string | null): SmsProblem => ({ temporary: false, unclear: true, code, text: "its answer doesn't say whether the SMS went out" });

/** A provider's code as it may be shown and kept: short, digits and letters only. */
export function safeCode(value: unknown): string | null {
  const code = typeof value === "number" || typeof value === "string" ? String(value).trim() : "";
  return /^[A-Za-z0-9_-]{1,12}$/.test(code) ? code : null;
}

export const text = (value: unknown) => (typeof value === "string" || typeof value === "number" ? String(value).trim() : "");
export const asNumber = (value: unknown) => { const digits = text(value).replace(/[^\d]/g, ""); return digits.length >= 10 ? `+${digits}` : text(value) || null; };
