import { safeOutboundFetch, type SafeOutboundInit, type SafeOutboundOptions, type SafeOutboundResponse } from "@/lib/server/safe-fetch";

// Every request to a workspace's dialler goes out here, so it always passes the SSRF guard,
// pinned DNS, no redirects and the timeout. Tests and local smoke scripts may swap the sender;
// production never can.
export type TelephonyTransport = (url: string, init: SafeOutboundInit, options: SafeOutboundOptions) => Promise<SafeOutboundResponse>;
let replacement: TelephonyTransport | null = null;

export function sendTelephonyRequest(url: string, init: SafeOutboundInit, options: SafeOutboundOptions) {
  return replacement ? replacement(url, init, options) : safeOutboundFetch(url, init, options);
}

export function setTelephonyTransportForTests(transport: TelephonyTransport | null) {
  if (process.env.NODE_ENV === "production") throw new Error("TEST_TRANSPORT_FORBIDDEN");
  replacement = transport;
}
