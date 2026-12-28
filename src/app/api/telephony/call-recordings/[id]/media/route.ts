import { requireCurrentUser } from "@/lib/server/auth";
import { readCallRecordingMediaForTenant } from "@/lib/server/call-recordings";
import { serverError } from "@/lib/server/http";

export const runtime = "nodejs";

// Plays or downloads a call's recording: a file the CRM stored, or the dialler's own link fetched by the
// server (16 Dec 2026: MCube recordings, which sent people to a link that never played).
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    const { id } = await params;
    const action = new URL(request.url).searchParams.get("action") === "DOWNLOAD" ? "DOWNLOAD" : "PLAY";
    const { bytes, contentType, extension } = await readCallRecordingMediaForTenant(user, id, action);
    return new Response(new Uint8Array(bytes), {
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(bytes.length),
        "Content-Disposition": `${action === "DOWNLOAD" ? "attachment" : "inline"}; filename="call-${id}.${extension}"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return new Response("Your session has ended. Sign in again to listen.", { status: 401 });
    if (error instanceof Error && error.message === "FORBIDDEN") return new Response("You don't have access to this recording.", { status: 403 });
    if (error instanceof Error && error.message === "RECORDING_EXPIRED") return new Response("This recording has expired and is no longer kept.", { status: 404 });
    if (error instanceof Error && ["CALL_LOG_NOT_FOUND", "RECORDING_NOT_AVAILABLE", "RECORDING_NOT_LOCAL"].includes(error.message)) return new Response("There is no recording for this call.", { status: 404 });
    if (error instanceof Error && error.message === "RECORDING_TOO_LARGE") return new Response("This recording is too large to open here.", { status: 413 });
    if (error instanceof Error && error.message === "RECORDING_FETCH_FAILED") return new Response("The dialler didn't return the recording. Try again in a moment.", { status: 502 });
    return serverError("Failed to open the call recording", error);
  }
}
