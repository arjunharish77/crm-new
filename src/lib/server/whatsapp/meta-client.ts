import { createHmac, timingSafeEqual } from "node:crypto";
import { metaErrorCode, type SendErrorCode } from "@/lib/whatsapp/rules";
import { OutboundTimeoutError, safeOutboundFetch, safeOutboundStream, type SafeOutboundResponse } from "@/lib/server/safe-fetch";

// Meta's Graph API for WhatsApp (version pinned; facts checked 22 Dec 2026). Tokens go only in the
// Authorization header, and nothing here logs a request, a response or a token.
const GRAPH = "https://graph.facebook.com/v26.0";

export type MetaCredentials = { accessToken: string; appSecret: string };
export type MetaHttp = (url: string, init: { method: string; headers: Record<string, string>; body?: string | FormData | Uint8Array<ArrayBuffer> }, options: { timeoutMs: number; maxResponseBytes: number }) => Promise<Pick<SafeOutboundResponse, "status" | "ok" | "text">>;

let http: MetaHttp = safeOutboundFetch;
let stream: typeof safeOutboundStream = safeOutboundStream;
/** Tests and the smoke run against a stand-in; production always uses the guarded fetch. */
export function setMetaHttpForTests(next: MetaHttp | null, nextStream: typeof safeOutboundStream | null = null) {
  if (process.env.NODE_ENV === "production") throw new Error("NOT_AVAILABLE");
  http = next ?? safeOutboundFetch;
  stream = nextStream ?? safeOutboundStream;
}

export class MetaApiError extends Error {
  constructor(readonly metaCode: number | null, readonly status: number, readonly badAppSecret = false) {
    super("META_API_ERROR");
    this.name = "MetaApiError";
  }
}

type Json = Record<string, unknown>;
const object = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {});
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(object) : []);
const parse = (text: string): Json | null => {
  try { return object(JSON.parse(text)); } catch { return null; }
};

function send(credentials: MetaCredentials, method: "GET" | "POST", path: string, params: Record<string, string> = {}, body?: unknown, timeoutMs = 15_000) {
  // The proof ties each call to the app: a leaked token alone isn't enough when the app requires it, and
  // a wrong app secret is found while connecting instead of when the first webhook fails.
  const query = new URLSearchParams({ ...params, appsecret_proof: createHmac("sha256", credentials.appSecret).update(credentials.accessToken).digest("hex") });
  return http(`${GRAPH}/${path}?${query}`, {
    method,
    headers: { Authorization: `Bearer ${credentials.accessToken}`, ...(body === undefined || body instanceof FormData ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: body instanceof FormData ? body : JSON.stringify(body) }),
  }, { timeoutMs, maxResponseBytes: 2 * 1024 * 1024 });
}

// Also used for lead forms and ad costs (capture/meta.ts): `body` for what mustn't stand in an address.
export async function call(credentials: MetaCredentials, method: "GET" | "POST", path: string, params?: Record<string, string>, body?: unknown): Promise<Json> {
  const response = await send(credentials, method, path, params, body);
  const json = parse(response.text);
  if (!response.ok || !json || json.error) {
    const error = object(json?.error);
    const code = Number(error.code);
    throw new MetaApiError(error.code !== undefined && Number.isFinite(code) ? code : null, response.status, /appsecret_proof/i.test(String(error.message ?? "")));
  }
  return json;
}

export async function pages(credentials: MetaCredentials, path: string, params: Record<string, string>): Promise<Json[]> {
  const rows: Json[] = [];
  let after: string | null = null;
  // 50 pages of 100 is far more than an account may hold; it only stops an endless loop.
  for (let page = 0; page < 50; page++) {
    const json = await call(credentials, "GET", path, { ...params, limit: "100", ...(after ? { after } : {}) });
    rows.push(...list(json.data));
    const paging = object(json.paging);
    const next: unknown = object(paging.cursors).after;
    if (!paging.next || typeof next !== "string") return rows;
    after = next;
  }
  throw new MetaApiError(null, 0);
}

export const metaPhoneNumbers = (credentials: MetaCredentials, accountId: string) =>
  pages(credentials, `${encodeURIComponent(accountId)}/phone_numbers`, { fields: "id,display_phone_number,verified_name,quality_rating" });
export const metaTemplates = (credentials: MetaCredentials, accountId: string) =>
  pages(credentials, `${encodeURIComponent(accountId)}/message_templates`, { fields: "id,name,language,category,status,components" });
export type CreateTemplateOutcome = { ok: true; id: string; status: string; category: string } | { ok: false; unavailable: boolean; message: string | null };
/** Sends a new template to Meta for review. A refusal comes back with Meta's own words for the admin. */
export async function metaCreateTemplate(credentials: MetaCredentials, accountId: string, template: Json): Promise<CreateTemplateOutcome> {
  let response: Awaited<ReturnType<typeof send>>;
  try {
    response = await send(credentials, "POST", `${encodeURIComponent(accountId)}/message_templates`, {}, template, 30_000);
  } catch {
    return { ok: false, unavailable: true, message: null };
  }
  const json = parse(response.text);
  if (!response.ok || !json || json.error) {
    const error = object(json?.error);
    const said = [error.error_user_title, error.error_user_msg].filter((part): part is string => typeof part === "string" && !!part.trim()).join(": ") || (typeof error.message === "string" ? error.message : "");
    // Shown to the admin as Meta wrote it, except that Meta repeats a malformed token in its own message: keys never leave the server.
    const words = [credentials.accessToken, credentials.appSecret].reduce((text, key) => (key ? text.split(key).join("…") : text), said);
    return { ok: false, unavailable: !json || response.status >= 500, message: words ? words.replace(/\s+/g, " ").trim().slice(0, 300) : null };
  }
  const status = String(json.status ?? "").toUpperCase();
  return { ok: true, id: String(json.id ?? ""), status: /^[A-Z][A-Z_]{1,39}$/.test(status) ? status : "PENDING", category: String(json.category ?? "").toUpperCase() };
}
/**
 * Why Meta didn't take a template's sample file. APP_ID: it doesn't know the app id with this token;
 * PERMISSION: the token may not upload for that app; FILE: it refused the file itself.
 */
export type SampleUploadOutcome = { ok: true; handle: string } | { ok: false; reason: "UNAVAILABLE" | "TOKEN" | "APP_SECRET" | "APP_ID" | "PERMISSION" | "FILE" };

/**
 * Gives Meta the sample picture, video or file a new template is reviewed with, and returns the handle the
 * "create template" call takes as `header_handle`. Meta's Resumable Upload API (guide "Upload a file",
 * read 26 Dec 2026), in two calls:
 *   POST /<APP_ID>/uploads?file_name=…&file_length=…&file_type=…   answers {"id":"upload:<UPLOAD_SESSION_ID>"}
 *   POST /upload:<UPLOAD_SESSION_ID>  with the headers "Authorization: OAuth <token>" and "file_offset: 0"
 *     and the file's bytes as the body                              answers {"h":"<UPLOADED_FILE_HANDLE>"}
 * The first call is made like every other call here (the token in the Authorization header, never in the
 * address, with the app-secret proof); the second as the guide writes it. Nothing is sent to anyone, so a
 * failure can simply be tried again by the admin.
 */
export async function metaUploadSample(credentials: MetaCredentials, appId: string, file: { bytes: Buffer; mimeType: string; fileName: string }): Promise<SampleUploadOutcome> {
  const refusal = (response: Awaited<ReturnType<MetaHttp>>, json: Json | null, step: "start" | "bytes"): SampleUploadOutcome => {
    const error = object(json?.error);
    if (response.status >= 500 || !json || !json.error) return { ok: false, reason: "UNAVAILABLE" };
    if (/appsecret_proof/i.test(String(error.message ?? ""))) return { ok: false, reason: "APP_SECRET" };
    const code = metaErrorCode(error.code);
    if (code === "TOKEN_INVALID") return { ok: false, reason: "TOKEN" };
    if (code === "PERMISSION_MISSING") return { ok: false, reason: "PERMISSION" };
    if (code === "RATE_LIMITED" || code === "UNAVAILABLE") return { ok: false, reason: "UNAVAILABLE" };
    // Anything else while starting is about the app id (Meta's code 100: no such object for this token);
    // once the bytes are going, it is about the file.
    return { ok: false, reason: step === "start" ? "APP_ID" : "FILE" };
  };
  let started: Awaited<ReturnType<MetaHttp>>;
  try {
    started = await send(credentials, "POST", `${encodeURIComponent(appId)}/uploads`, { file_name: file.fileName, file_length: String(file.bytes.length), file_type: file.mimeType }, undefined, 30_000);
  } catch {
    return { ok: false, reason: "UNAVAILABLE" };
  }
  const session = parse(started.text);
  const sessionId = typeof session?.id === "string" ? session.id : "";
  if (!started.ok || session?.error) return refusal(started, session, "start");
  // The session's name goes into the address of the second call: only the shape Meta gives is let through.
  // (Meta's looks like "upload:<letters and digits>?sig=<letters and digits>".)
  if (!/^upload:[A-Za-z0-9_.~:=%+/-]{1,1500}(\?[A-Za-z0-9_.~:=%+&/-]{0,500})?$/.test(sessionId) || sessionId.includes("..")) return { ok: false, reason: "UNAVAILABLE" };
  const proof = createHmac("sha256", credentials.appSecret).update(credentials.accessToken).digest("hex");
  let uploaded: Awaited<ReturnType<MetaHttp>>;
  try {
    uploaded = await http(`${GRAPH}/${sessionId}${sessionId.includes("?") ? "&" : "?"}appsecret_proof=${proof}`, { method: "POST", headers: { Authorization: `OAuth ${credentials.accessToken}`, file_offset: "0", "Content-Type": "application/octet-stream" }, body: new Uint8Array(file.bytes) }, { timeoutMs: 120_000, maxResponseBytes: 64 * 1024 });
  } catch {
    return { ok: false, reason: "UNAVAILABLE" };
  }
  const json = parse(uploaded.text);
  const handle = typeof json?.h === "string" ? json.h.trim() : "";
  // A large file's handle can be long and hold several lines; it is passed on as Meta gave it.
  if (uploaded.ok && !json?.error && handle && handle.length <= 60_000) return { ok: true, handle };
  return refusal(uploaded, json, "bytes");
}
/** Asks Meta to deliver this account's events to the app's webhook. Safe to repeat. */
export const metaSubscribe = (credentials: MetaCredentials, accountId: string) => call(credentials, "POST", `${encodeURIComponent(accountId)}/subscribed_apps`);

export type SendOutcome =
  | { kind: "ACCEPTED"; providerId: string; userId: string | null }
  /** `certain`: Meta itself said no (a 4xx answer with its own error code), so it took nothing and the message may be sent once more in another form. */
  | { kind: "REFUSED"; code: SendErrorCode; certain?: true }
  | { kind: "RETRY"; code: SendErrorCode }
  /** Meta may have taken the message. Never sent again by itself. */
  | { kind: "UNKNOWN" };

// Failures from before anything was sent: trying again can't send twice.
const NOT_SENT = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT"]);
function neverLeft(error: unknown): boolean {
  if (error instanceof OutboundTimeoutError) return false;
  const item = error as { code?: string; reason?: string; cause?: { code?: string } } | null;
  return NOT_SENT.has(String(item?.cause?.code ?? item?.code ?? "")) || [item?.code, item?.reason].includes("UNRESOLVED");
}

export async function metaSendMessage(credentials: MetaCredentials, phoneNumberId: string, message: Json): Promise<SendOutcome> {
  let response: Awaited<ReturnType<MetaHttp>>;
  try {
    response = await send(credentials, "POST", `${encodeURIComponent(phoneNumberId)}/messages`, {}, { messaging_product: "whatsapp", recipient_type: "individual", ...message }, 20_000);
  } catch (error) {
    return neverLeft(error) ? { kind: "RETRY", code: "UNAVAILABLE" } : { kind: "UNKNOWN" };
  }
  const json = parse(response.text);
  const providerId = list(json?.messages)[0]?.id;
  if (response.ok && typeof providerId === "string" && providerId) {
    const userId = list(json?.contacts)[0]?.user_id;
    return { kind: "ACCEPTED", providerId, userId: typeof userId === "string" && userId ? userId : null };
  }
  if (!json?.error) return response.status >= 400 && response.status < 500 ? { kind: "REFUSED", code: "REFUSED" } : { kind: "UNKNOWN" };
  const code = metaErrorCode(object(json.error).code);
  // Meta took nothing in both cases. A message of a campaign that meets the sending limit stays queued
  // until the campaign is resumed (marketing-whatsapp.ts); anyone else's is tried again as before.
  if (code === "RATE_LIMITED" || code === "SENDING_LIMIT") return { kind: "RETRY", code };
  const certain = response.status >= 400 && response.status < 500 && Number.isFinite(Number(object(json.error).code ?? NaN));
  return { kind: "REFUSED", code, ...(certain ? { certain: true as const } : {}) };
}

/** Gives Meta a file to send. Nothing reaches the customer yet, so any failure on the way can be tried again. */
export async function metaUpload(credentials: MetaCredentials, phoneNumberId: string, file: { bytes: Buffer; mimeType: string; fileName: string }): Promise<{ mediaId: string } | Extract<SendOutcome, { kind: "REFUSED" | "RETRY" }>> {
  const form = new FormData();
  form.set("messaging_product", "whatsapp");
  form.set("type", file.mimeType);
  form.set("file", new Blob([new Uint8Array(file.bytes)], { type: file.mimeType }), file.fileName);
  let response: Awaited<ReturnType<MetaHttp>>;
  try {
    response = await send(credentials, "POST", `${encodeURIComponent(phoneNumberId)}/media`, {}, form, 90_000);
  } catch {
    return { kind: "RETRY", code: "UNAVAILABLE" };
  }
  const json = parse(response.text);
  if (response.ok && typeof json?.id === "string" && json.id) return { mediaId: json.id };
  if (response.status >= 500 || !json?.error) return { kind: "RETRY", code: "UNAVAILABLE" };
  const code = metaErrorCode(object(json.error).code);
  if (code === "RATE_LIMITED" || code === "SENDING_LIMIT" || code === "UNAVAILABLE") return { kind: "RETRY", code };
  return { kind: "REFUSED", code: code === "REFUSED" ? "FILE_REFUSED" : code };
}

/** Where a received file can be fetched for the next five minutes. */
export async function metaMedia(credentials: MetaCredentials, mediaId: string, phoneNumberId: string): Promise<{ url: string; mimeType: string | null; size: number | null }> {
  const json = await call(credentials, "GET", encodeURIComponent(mediaId), { phone_number_id: phoneNumberId });
  if (typeof json.url !== "string") throw new MetaApiError(null, 200);
  const size = Number(json.file_size);
  return { url: json.url, mimeType: typeof json.mime_type === "string" ? json.mime_type : null, size: json.file_size != null && Number.isFinite(size) && size >= 0 ? size : null };
}

// The access token goes with the download, so only to Meta's own addresses.
const META_FILE_HOST = /(^|\.)(fbsbx\.com|fbcdn\.net|facebook\.com|whatsapp\.net)$/;
export async function metaDownload<T>(credentials: MetaCredentials, url: string, save: (body: ReadableStream<Uint8Array>) => Promise<T>): Promise<T> {
  const target = new URL(url);
  if (target.protocol !== "https:" || !META_FILE_HOST.test(target.hostname)) throw new Error("FILE_ADDRESS_REFUSED");
  return stream(url, { method: "GET", headers: { Authorization: `Bearer ${credentials.accessToken}` } }, { timeoutMs: 120_000 }, async (response) => {
    if (!response.ok || !response.body) throw new Error("FILE_NOT_AVAILABLE");
    return save(response.body);
  });
}

export function signatureMatches(rawBody: Buffer, header: string | null, appSecret: string): boolean {
  const given = /^sha256=([0-9a-f]{64})$/i.exec(header ?? "")?.[1];
  if (!given || !appSecret) return false;
  return timingSafeEqual(createHmac("sha256", appSecret).update(rawBody).digest(), Buffer.from(given, "hex"));
}
