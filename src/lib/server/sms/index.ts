import { SMS_PROVIDERS, isSmsConnector, smsConfigProblem, type SmsConnectorType } from "@/lib/sms/providers";
import { safeOutboundFetch } from "@/lib/server/safe-fetch";
import { PermanentSendError } from "@/lib/server/smtp-sender";
import { nothingWasSent, UnclearSendError } from "@/lib/server/unclear-send";
import { msg91 } from "./msg91";
import { plivoSms } from "./plivo";
import { twilio } from "./twilio";
import type { SmsAdapter, SmsDlt } from "./types";

// Sends one SMS through MSG91, Plivo or Twilio. The generic web API stays in communications.ts.

const ADAPTERS: Record<SmsConnectorType, SmsAdapter> = { MSG91: msg91, PLIVO: plivoSms, TWILIO: twilio };
export const smsAdapter = (type: unknown): SmsAdapter | null => (isSmsConnector(type) ? ADAPTERS[type] : null);

/** The one way out, so that a test can put its own answers here and nothing real is ever called. */
export const smsTransport = { fetch: safeOutboundFetch };

const TIMEOUT_MS = 20_000;
const MAX_ANSWER_BYTES = 64 * 1024;

/**
 * The provider's message id, or an error: PermanentSendError when trying again can't help (number, sender,
 * keys), UnclearSendError when the SMS may have gone out, an ordinary one when it surely didn't. No error holds the text, the number, a key or the provider's own words.
 */
export async function sendConnectorSms(input: {
  provider: { providerType: string; config?: Record<string, any> | null; secretConfig?: Record<string, any> | null };
  sender: string; recipient: string; body: string; dlt: SmsDlt; statusCallback: string | null;
}): Promise<{ providerMessageId: string | null }> {
  const adapter = smsAdapter(input.provider.providerType);
  if (!adapter) throw new PermanentSendError("SMS_PROVIDER_NOT_KNOWN");
  const label = SMS_PROVIDERS[adapter.type].label;
  const config = input.provider.config ?? {}, secrets = input.provider.secretConfig ?? {};
  const missing = smsConfigProblem(adapter.type, config, secrets);
  if (missing) throw new PermanentSendError(`SMS_NOT_SET_UP: ${missing}`);
  const { url, ...init } = adapter.request({ ...input, config, secrets });
  let response: { status: number; ok: boolean; text: string };
  try {
    response = await smsTransport.fetch(url, init, { timeoutMs: TIMEOUT_MS, maxResponseBytes: MAX_ANSWER_BYTES });
  } catch (error) {
    // Not the cause: it isn't needed to try again, and nothing of the request may end in a log.
    if (nothingWasSent(error)) throw new Error(`SMS_TEMPORARY: ${label} couldn't be reached`);
    throw new UnclearSendError(`SMS_UNCONFIRMED: no answer from ${label}`);
  }
  const { providerMessageId, error } = adapter.answer(response);
  if (!error) return { providerMessageId };
  if (error.unclear) throw new UnclearSendError(`SMS_UNCONFIRMED: ${error.text} (${[label, error.code].filter(Boolean).join(" ")})`);
  const words = `${error.temporary ? "SMS_TEMPORARY" : "SMS_REFUSED"}: ${error.text} (${[label, error.code].filter(Boolean).join(" ")})`;
  throw error.temporary ? new Error(words) : new PermanentSendError(words);
}
