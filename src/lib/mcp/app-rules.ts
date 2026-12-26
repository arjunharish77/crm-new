// Which AI app is asking, and where a person may be sent back to (owner decision 8). Pure rules: the list
// itself is in "McpApp".
export type McpAppRow = {
  id: string;
  name: string;
  clientId: string;
  clientIdRule: "EXACT" | "UNDER";
  redirectUris: string[];
  loopback: boolean;
  addressRanges: string[];
  isActive: boolean;
};

/** Also the Super Admin's check when an app is added (src/lib/mcp/app-editor.ts), so nothing is saved that can't match. */
export function plainHttpsUrl(value: string): URL | null {
  // Only an address that reads back exactly as written, so "https://claude.ai/../x", another host after an
  // "@", or odd escapes can't pass as something else.
  if (value.length > 500 || /[\s\\]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash || url.search) return null;
    return url.href === value ? url : null;
  } catch {
    return null;
  }
}

export function appMatchesClientId(app: Pick<McpAppRow, "clientId" | "clientIdRule">, clientId: string) {
  if (!plainHttpsUrl(clientId)) return false;
  if (app.clientIdRule === "EXACT") return clientId === app.clientId;
  return app.clientId.endsWith("/") && clientId.startsWith(app.clientId);
}

/** The app for a client id: an exact entry wins over one that covers a whole site. */
export function findAppForClientId<T extends McpAppRow>(apps: readonly T[], clientId: unknown): T | null {
  if (typeof clientId !== "string") return null;
  const matches = apps.filter((app) => app.isActive && appMatchesClientId(app, clientId));
  return matches.find((app) => app.clientIdRule === "EXACT") ?? matches.sort((a, b) => b.clientId.length - a.clientId.length)[0] ?? null;
}

const LOOPBACK = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::([1-9]\d{0,4}))?\/callback$/;

/** Exact match with the approved return addresses; an app on the person's computer may use any port. */
export function redirectAllowed(app: Pick<McpAppRow, "redirectUris" | "loopback">, redirectUri: unknown): redirectUri is string {
  if (typeof redirectUri !== "string" || redirectUri.length > 500) return false;
  if (app.redirectUris.includes(redirectUri)) return true;
  if (!app.loopback) return false;
  const match = LOOPBACK.exec(redirectUri);
  return !!match && (!match[1] || Number(match[1]) <= 65_535);
}
