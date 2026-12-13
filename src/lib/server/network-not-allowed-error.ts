import { NETWORK_NOT_ALLOWED_MESSAGE } from "@/lib/sign-in-network-message";

export type NetworkRefusalReason = "NOT_ALLOWED" | "BLOCKED" | "UNKNOWN_IP";

// Thrown by requireCurrentUser when the workspace only allows approved networks and this
// request comes from elsewhere. serverError (http.ts) turns it into a 401 that says why.
export class NetworkNotAllowedError extends Error {
  constructor(public readonly reason: NetworkRefusalReason) {
    super("NETWORK_NOT_ALLOWED");
    this.name = "NetworkNotAllowedError";
  }

  get userMessage() {
    return NETWORK_NOT_ALLOWED_MESSAGE;
  }
}
