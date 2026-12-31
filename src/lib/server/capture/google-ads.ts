import { connectionFails, keysOf, type Account, type Connection, type ConnectionConfig, type GoogleKeys } from "@/lib/server/capture/connections";
import type { SpendRow } from "@/lib/server/capture/meta";
import { SourceError } from "@/lib/server/capture/sources";
import { safeOutboundFetch, type SafeOutboundResponse } from "@/lib/server/safe-fetch";

// Reading what Google Ads campaigns cost (Google Ads API v26, read 31 Dec 2026; served until November 2027). Leads don't
// need it: Google posts those by itself. Keys go only in headers and the body; nothing here logs a request or an answer.
const API = "https://googleads.googleapis.com/v26", TOKENS = "https://www.googleapis.com/oauth2/v3/token";

export type GoogleHttp = (url: string, init: { method: string; headers: Record<string, string>; body?: string }, options: { timeoutMs: number; maxResponseBytes: number }) => Promise<Pick<SafeOutboundResponse, "status" | "ok" | "text">>;
let http: GoogleHttp = safeOutboundFetch;
export function setGoogleHttpForTests(next: GoogleHttp | null) {
  if (process.env.NODE_ENV === "production") throw new Error("NOT_AVAILABLE");
  http = next ?? safeOutboundFetch;
}

/** The same way out for the results (results-google.ts), so that one stand-in answers for all of Google. */
export const askGoogle: GoogleHttp = (url, init, options) => http(url, init, options);

type Json = Record<string, any>;
export class GoogleRefused extends Error { constructor(readonly words: string, readonly keysAreOver: boolean) { super("GOOGLE_ADS_REFUSED"); } }
const parse = (text: string): any => { try { return JSON.parse(text); } catch { return null; } };

export async function accessToken(clientId: string, keys: GoogleKeys): Promise<string> {
  const response = await http(TOKENS, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", client_id: clientId, client_secret: keys.clientSecret, refresh_token: keys.refreshToken }).toString() }, { timeoutMs: 15_000, maxResponseBytes: 64 * 1024 });
  const json = parse(response.text) as Json | null;
  if (response.ok && typeof json?.access_token === "string") return json.access_token;
  if (json?.error === "invalid_grant") throw new GoogleRefused("Google doesn't accept the refresh token any more. Make a new one and enter it here.", true);
  if (json?.error === "invalid_client" || json?.error === "unauthorized_client") throw new GoogleRefused("The client ID and client secret don't belong together.", true);
  throw new GoogleRefused("Google couldn't be reached. Try again in a few minutes.", false);
}

function refusal(status: number, text: string): GoogleRefused {
  // Google's own code words; its messages can name accounts, so they aren't passed on.
  if (/DEVELOPER_TOKEN_NOT_APPROVED|DEVELOPER_TOKEN_PROHIBITED/.test(text)) return new GoogleRefused("Google hasn't approved this developer token for real accounts yet.", false);
  if (/DEVELOPER_TOKEN/.test(text)) return new GoogleRefused("The developer token isn't right.", true);
  if (/USER_PERMISSION_DENIED|CUSTOMER_NOT_FOUND|CUSTOMER_NOT_ENABLED/.test(text) || status === 403) return new GoogleRefused("These keys have no access to this Google Ads account.", false);
  if (status === 401) return new GoogleRefused("Google doesn't accept these keys.", true);
  if (status === 429 || /RESOURCE_EXHAUSTED/.test(text)) return new GoogleRefused("Google asks us to wait. It is tried again.", false);
  return new GoogleRefused("Google couldn't be reached. Try again in a few minutes.", false);
}
export async function search(token: string, keys: GoogleKeys, managerId: string, customerId: string, gaql: string): Promise<Json[]> {
  const response = await http(`${API}/customers/${customerId}/googleAds:searchStream`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "developer-token": keys.developerToken, "login-customer-id": managerId, "Content-Type": "application/json" }, body: JSON.stringify({ query: gaql }) }, { timeoutMs: 30_000, maxResponseBytes: 8 * 1024 * 1024 });
  if (!response.ok) throw refusal(response.status, response.text);
  const parts = parse(response.text);
  if (!Array.isArray(parts)) throw new GoogleRefused("Google sent something we can't read.", false);
  return parts.flatMap((part: Json) => (Array.isArray(part?.results) ? part.results : []));
}

/** Tries the keys and lists the ad accounts they open. */
export async function lookAtGoogle(config: ConnectionConfig, keys: GoogleKeys): Promise<{ accounts: Account[] }> {
  try {
    const rows = await search(await accessToken(config.clientId!, keys), keys, config.managerId!, config.managerId!, "SELECT customer_client.id, customer_client.descriptive_name, customer_client.currency_code FROM customer_client WHERE customer_client.manager = FALSE AND customer_client.status = 'ENABLED'");
    return { accounts: rows.map((item) => ({ id: String(item.customerClient?.id ?? ""), name: String(item.customerClient?.descriptiveName ?? "").slice(0, 200), currency: String(item.customerClient?.currencyCode ?? "").slice(0, 3) })).filter((item) => /^\d{1,20}$/.test(item.id)).slice(0, 500) };
  } catch (error) { throw new SourceError(error instanceof GoogleRefused ? error.words : "Google couldn't be reached. Try again in a few minutes."); }
}

export async function googleSpend(connection: Connection, accountId: string, from: string, to: string): Promise<{ currency: string; rows: SpendRow[] }> {
  if (![from, to].every((day) => /^\d{4}-\d{2}-\d{2}$/.test(day))) throw new Error("INVALID_DAY");
  const keys = keysOf<GoogleKeys>(connection), { managerId, clientId } = connection.config;
  try {
    const rows = await search(await accessToken(clientId!, keys), keys, managerId!, accountId.replace(/\D/g, ""), `SELECT segments.date, campaign.id, campaign.name, metrics.cost_micros, metrics.clicks, metrics.impressions, customer.currency_code FROM campaign WHERE segments.date BETWEEN '${from}' AND '${to}' AND metrics.impressions > 0`);
    return {
      currency: String(rows[0]?.customer?.currencyCode ?? ""),
      rows: rows.map((item) => ({ day: String(item.segments?.date ?? ""), campaignId: String(item.campaign?.id ?? ""), campaignName: String(item.campaign?.name ?? "").slice(0, 300), amount: Math.round((Number(item.metrics?.costMicros) || 0) / 10_000) / 100, clicks: Number(item.metrics?.clicks) || 0, impressions: Number(item.metrics?.impressions) || 0 })).filter((item) => /^\d{4}-\d{2}-\d{2}$/.test(item.day)),
    };
  } catch (error) {
    if (!(error instanceof GoogleRefused)) throw error;
    if (error.keysAreOver) await connectionFails(connection, error.words);
    throw new SourceError(error.words);
  }
}
