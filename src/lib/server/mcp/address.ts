import { appBaseUrlString } from "@/lib/app-url";

/** The address people type into their AI app, and the only one a pass works at. */
export function mcpAddress() {
  const raw = String(process.env.MCP_PUBLIC_URL ?? "").trim().replace(/^['"]+|['"]+$/g, "");
  if (raw) {
    try {
      const url = new URL(raw);
      if (url.protocol === "https:" || url.protocol === "http:") return `${url.origin}${url.pathname}`.replace(/\/$/, "");
    } catch {
      // An unreadable value falls back to the CRM's own address.
    }
  }
  return `${appBaseUrlString()}/mcp`;
}

/** Who issues passes: the CRM's own address, where people are signed in. */
export function mcpIssuer() {
  return appBaseUrlString();
}

/** Where an app reads which sign-in protects the MCP address (RFC 9728). */
export function mcpResourceMetadataAddress() {
  const url = new URL(mcpAddress());
  return `${url.origin}/.well-known/oauth-protected-resource${url.pathname}`;
}

/** The address as an app may write it: same origin and path, with or without a last slash. */
export function isMcpAddress(value: unknown) {
  if (typeof value !== "string" || value.length > 500) return false;
  try {
    const url = new URL(value);
    if (url.search || url.hash || url.username || url.password) return false;
    return `${url.origin}${url.pathname}`.replace(/\/$/, "") === mcpAddress();
  } catch {
    return false;
  }
}
