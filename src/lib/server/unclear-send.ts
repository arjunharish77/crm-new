// SVC-01 (audit of January 2027): a failed send is one of three kinds. Refused for good (PermanentSendError), surely
// not taken (any other error: tried again later), or unclear: the request may have reached the provider, and nobody
// can say whether the message went out. An unclear one is never sent again by itself (owner, 1 January 2027).

/** The message may have gone out. The text is our own, without the provider's words or anything of the message. */
export class UnclearSendError extends Error {
  readonly unclear = true as const;
  constructor(message: string) {
    super(message);
    this.name = "UnclearSendError";
  }
}

export function isUnclearSendError(error: unknown): boolean {
  return !!error && typeof error === "object" && (error as { unclear?: unknown }).unclear === true;
}

// The name wasn't found, nobody listened, or the two sides never agreed on a secure connection.
const NOT_CONNECTED = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_INVALID_ARG",
  "ERR_TLS_CERT_ALTNAME_INVALID", "ERR_SSL_WRONG_VERSION_NUMBER", "ERR_SSL_UNSUPPORTED_PROTOCOL", "ERR_SSL_NO_PROTOCOLS_AVAILABLE",
  "ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION", "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE", "ERR_SSL_TLSV1_UNRECOGNIZED_NAME",
  // The server's certificate (Node's X.509 codes). It is checked before anything is sent.
  "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "CERT_REVOKED", "CERT_REJECTED", "CERT_UNTRUSTED", "CERT_CHAIN_TOO_LONG", "CERT_SIGNATURE_FAILURE", "INVALID_CA", "INVALID_PURPOSE", "HOSTNAME_MISMATCH",
]);

/** Whether an error of safeOutboundFetch proves that nothing was sent. Anything it doesn't know doesn't. */
export function nothingWasSent(error: unknown): boolean {
  const item = error as { name?: string; message?: string; beforeSending?: boolean; cause?: unknown } | null;
  if (!item || typeof item !== "object") return false;
  // By name, not by class: the address check's own refusal, and a time limit that ended during the name lookup.
  if (item.name === "UnsafeDestinationError" || item.beforeSending === true) return true;
  // fetch() couldn't even build the request (an address or a header it doesn't take).
  if (item.name === "TypeError" && !item.cause && !["fetch failed", "terminated"].includes(String(item.message))) return true;
  return neverConnected(item.cause);
}

function neverConnected(cause: unknown): boolean {
  const item = cause as { code?: string; syscall?: string; message?: string; errors?: unknown } | null | undefined;
  if (!item || typeof item !== "object") return false;
  // Several addresses tried, one after the other.
  if (Array.isArray(item.errors) && item.errors.length) return item.errors.every(neverConnected);
  return NOT_CONNECTED.has(String(item.code ?? "")) || item.syscall === "connect" || item.message === "bad port"
    || /before secure TLS connection was established/.test(String(item.message ?? ""));
}
