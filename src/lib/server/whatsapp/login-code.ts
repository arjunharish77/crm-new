import { openSecretJson, sealSecretJson, type SecretContext } from "@/lib/server/secret-encryption";

// A login code (W15) waits in its message only sealed: the message's text says "Login code sent", and what
// Meta is to get is kept under the workspace's key, tied to that one message, until it has been sent or
// has failed; then it is removed (messages.ts). Nothing here logs.

const context = (tenantId: string, messageId: string): SecretContext => ({ purpose: "whatsapp.connection", tenantId, ref: null, binding: messageId.replace(/[^A-Za-z0-9_-]/g, "") });

/** What Meta is to get for a login-code message, sealed for this message alone. */
export const sealLoginCode = (tenantId: string, messageId: string, components: unknown[]): Record<string, unknown> => sealSecretJson({ components }, context(tenantId, messageId));

/** The sealed part opened again at the moment of sending; null when it can't be read (the message then fails). */
export function openLoginCode(tenantId: string, messageId: string, sealed: unknown): unknown[] | null {
  try {
    const opened = openSecretJson<{ components?: unknown }>(sealed, context(tenantId, messageId));
    return Array.isArray(opened.components) ? opened.components : null;
  } catch {
    return null;
  }
}
