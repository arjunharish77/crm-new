import { NextResponse } from "next/server";
import { forbidden, serverError, unauthorized, userMessage } from "./http";
import { BrandingError } from "./tenant-branding-rules";
import { checkRateLimit } from "./rate-limit";

export function brandingError(error: unknown) {
  if (error instanceof BrandingError) return userMessage(error.message, error.status);
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  if (error instanceof Error && error.message.startsWith("IMPERSONATION_BLOCKED:")) return userMessage("End the support impersonation session before changing branding.", 403);
  if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
  return serverError("The workspace branding could not be updated", error);
}

export async function limitBrandingChanges(tenantId: string) {
  const limit = await checkRateLimit({ key: `branding:${tenantId}`, limit: 20, windowSeconds: 60 });
  if (!limit.allowed) throw new BrandingError("RATE_LIMITED", "Too many branding changes. Try again in a minute.", 429);
}

export async function cappedBrandingBody(request: Request, limit: number) {
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > limit)) throw new BrandingError("BODY_SIZE", "The upload is too large.", 413);
  const reader = request.body?.getReader();
  if (!reader) throw new BrandingError("BODY_REQUIRED", "A request body is required.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > limit) { await reader.cancel(); throw new BrandingError("BODY_SIZE", "The upload is too large.", 413); }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks);
}

export async function brandingJson(request: Request) {
  try { return JSON.parse((await cappedBrandingBody(request, 2048)).toString("utf8")) as Record<string, unknown>; }
  catch (error) { if (error instanceof BrandingError) throw error; throw new BrandingError("INVALID_JSON", "Enter a valid subdomain."); }
}

export function privateBrandingResponse(value: unknown) {
  return NextResponse.json(value, { headers: { "Cache-Control": "private, no-store" } });
}
