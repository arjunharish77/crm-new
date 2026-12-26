import { DIRECT_DOWNLOADS, type DirectDownloadKey } from "@/lib/security-activity";
import { writeAuditRow, type AuditWriter } from "@/lib/server/audit-write";
import { logEvent } from "@/lib/server/logger";

// The audit line of a file that is sent to the browser as it is made (owner decision 10, 25 Dec 2026):
// a dashboard tab as PDF, a payout statement, a partner invoice, an import's report, an app's delivery
// log. They left no trace before, so Settings › Security & compliance › Export activity could not show
// them. Which record type and action each kind is saved under is in DIRECT_DOWNLOADS, the list the page
// reads, so the writer and the reader can't drift apart.
//
// Like the other download lines (an export's file, a call recording) this never stops the download: a
// line that can't be written is logged as an error instead.

export async function recordDirectDownload(
  user: AuditWriter,
  kind: DirectDownloadKey,
  entityId: string,
  facts: { rows?: number | null; viaSignedUrl?: boolean } = {},
): Promise<void> {
  const { entityType, action, format } = DIRECT_DOWNLOADS[kind];
  try {
    await writeAuditRow(user, {
      action,
      entityType,
      entityId: String(entityId),
      // A link that needs no sign-in is marked the way an export's link download is.
      after: facts.viaSignedUrl ? { viaSignedUrl: true } : undefined,
      extraMetadata: { download: kind, format, ...(typeof facts.rows === "number" && Number.isFinite(facts.rows) ? { rows: Math.max(0, Math.trunc(facts.rows)) } : {}) },
    });
  } catch (error) {
    logEvent("error", "DOWNLOAD_AUDIT_FAILED", { tenantId: user.tenantId, kind, error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200) });
  }
}
