import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { query, queryOne, execute, queryAsSystem, executeAsSystem } from "@/lib/db/query";
import { createAuditLog } from "@/lib/server/crm";
import { canOpenLinked } from "@/lib/server/open-links";
import { reportsTo } from "@/lib/server/reporting-line";
import { isConnectedCall } from "@/lib/server/reports/calls/definitions";
import { requireTenantId } from "@/lib/server/tenant-guard";
import { readPrivateFile, deletePrivateFile } from "@/lib/storage/file-storage";

type TenantUser = {
  id: string;
  tenantId: string | null;
  isTenantAdmin?: boolean;
  isPlatformAdmin?: boolean;
  role?: { permissions?: any } | string | null;
};

function hasRecordingAdminAccess(user: TenantUser) {
  const rolePermissions = typeof user.role === "object" && user.role ? (user.role as any).permissions : null;
  return Boolean(user.isTenantAdmin || user.isPlatformAdmin || isTenantAdminPermissions(rolePermissions));
}

// Metadata only -- the raw recordingUrl is deliberately never included here. A caller who
// wants to actually play/download a specific recording must go through
// getCallRecordingForTenant below, which is the one place a permission check and an audit log
// entry both happen. Listing metadata itself is scoped by record access to the given Lead/
// Opportunity (canOpenLinked: record access and the role's level), not a separate admin gate -- anyone who can already see the record can
// see that a call happened and whether it has a recording, just not play it without the
// explicit, audited action. A transcript's text isn't sent either: no screen shows it here.
export async function listCallRecordingsForTenant(
  user: TenantUser,
  filter: { leadId?: string | null; opportunityId?: string | null },
) {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  if (filter.leadId && !(await canOpenLinked(user, "LEAD", filter.leadId))) throw new Error("LEAD_NOT_FOUND");
  if (filter.opportunityId && !(await canOpenLinked(user, "OPPORTUNITY", filter.opportunityId))) throw new Error("OPPORTUNITY_NOT_FOUND");
  if (!filter.leadId && !filter.opportunityId) return [];

  const conditions = [`"tenantId" = $1`];
  const values: unknown[] = [tenantId];
  if (filter.leadId) {
    conditions.push(`"leadId" = $${values.length + 1}`);
    values.push(filter.leadId);
  }
  if (filter.opportunityId) {
    conditions.push(`"opportunityId" = $${values.length + 1}`);
    values.push(filter.opportunityId);
  }

  const rows = await query<any>(
    `select id, provider, direction, status, duration, "ringSeconds", "agentId", "leadId", "opportunityId",
            "startedAt", "endedAt", "recordingExpiresAt", (coalesce(transcript, '') <> '') as "hasTranscript",
            ("recordingUrl" is not null) as "hasRecording"
     from "TelephonyCallLog"
     where ${conditions.join(" and ")}
     order by "startedAt" desc
     limit 100`,
    values,
  );

  const now = Date.now();
  return rows.map((row) => ({ ...row, hasRecording: row.hasRecording && isConnectedCall(row) })).map((row) => ({
    ...row,
    isExpired: row.hasRecording && row.recordingExpiresAt ? new Date(row.recordingExpiresAt).getTime() <= now : false,
  }));
}

// The one gated path to an actual recording URL. Access is granted to: a tenant/platform
// admin, the agent who was on the call, or anyone with record access to the call's linked
// Lead/Opportunity (canOpenLinked) -- deliberately broader than an admin-only gate, since reps need to
// review their own calls, but never a blanket "any authenticated user in the tenant" the way
// the pre-existing Telephony settings route exposed the webhook secret before this session's
// earlier fix. Only an answered call (some talk time, the reports' "Connected") has a recording to open:
// diallers also send one for the ringing of a call nobody picked up (owner, 28 Dec 2026).
async function authorizeCallRecording(user: TenantUser, callLogId: string, action: "PLAY" | "DOWNLOAD") {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  const call = await queryOne<any>(
    `select id, status, duration, "recordingUrl", "recordingExpiresAt", "agentId", "leadId", "opportunityId"
     from "TelephonyCallLog" where "tenantId" = $1 and id = $2 limit 1`,
    [tenantId, callLogId],
  );
  if (!call) throw new Error("CALL_LOG_NOT_FOUND");

  let allowed = hasRecordingAdminAccess(user) || call.agentId === user.id;
  if (!allowed) allowed = await reportsTo(user, call.agentId);
  if (!allowed && call.leadId) allowed = await canOpenLinked(user, "LEAD", call.leadId);
  if (!allowed && call.opportunityId) allowed = await canOpenLinked(user, "OPPORTUNITY", call.opportunityId);
  if (!allowed) throw new Error("FORBIDDEN");

  if (!call.recordingUrl || !isConnectedCall(call)) throw new Error("RECORDING_NOT_AVAILABLE");
  if (call.recordingExpiresAt && new Date(call.recordingExpiresAt).getTime() <= Date.now()) throw new Error("RECORDING_EXPIRED");

  await createAuditLog(user, action, "TELEPHONY_RECORDING", callLogId, null, { action }, null).catch(() => undefined);

  return { recordingUrl: call.recordingUrl as string };
}

// The address is always the CRM's own: the dialler's link never reaches the browser (owner, 28 Dec 2026).
export async function getCallRecordingForTenant(user: TenantUser, callLogId: string, action: "PLAY" | "DOWNLOAD") {
  await assertTenantModule(user, "TELEPHONY");
  await authorizeCallRecording(user, callLogId, action);
  return { recordingUrl: `/api/telephony/call-recordings/${encodeURIComponent(callLogId)}/media?action=${action}` };
}

export async function readCallRecordingForTenant(user: TenantUser, callLogId: string, action: "PLAY" | "DOWNLOAD") {
  await assertTenantModule(user, "TELEPHONY");
  const call = await authorizeCallRecording(user, callLogId, action);
  if (!call.recordingUrl.startsWith("vps://telephony/")) throw new Error("RECORDING_NOT_LOCAL");
  const storageKey = call.recordingUrl.slice("vps://".length);
  if (!/^telephony\/[a-f0-9-]{36}\/[a-f0-9-]{36}\.mp3$/i.test(storageKey)) throw new Error("RECORDING_NOT_LOCAL");
  return readPrivateFile(storageKey);
}

// The recording for the in-app player and download (16 Dec 2026): a file the CRM stored (Plivo), or the
// dialler's own link (MCube sends a public URL), fetched by the server so the person's access is checked,
// the play/download is audited and the link itself never reaches the browser. Guarded download: public
// addresses only, every redirect checked, 60 s, 50 MB at most.
const RECORDING_MAX_BYTES = 50 * 1024 * 1024;

function recordingContentType(declared: string | null, url: string) {
  const type = (declared ?? "").split(";")[0].trim().toLowerCase();
  if (type.startsWith("audio/")) return type;
  const path = (() => { try { return new URL(url).pathname.toLowerCase(); } catch { return ""; } })();
  if (path.endsWith(".wav")) return "audio/wav";
  if (path.endsWith(".ogg") || path.endsWith(".oga")) return "audio/ogg";
  if (path.endsWith(".m4a") || path.endsWith(".mp4")) return "audio/mp4";
  if (path.endsWith(".webm")) return "audio/webm";
  return "audio/mpeg";
}

export async function readCallRecordingMediaForTenant(user: TenantUser, callLogId: string, action: "PLAY" | "DOWNLOAD"): Promise<{ bytes: Buffer; contentType: string; extension: string }> {
  await assertTenantModule(user, "TELEPHONY");
  const call = await authorizeCallRecording(user, callLogId, action);
  if (call.recordingUrl.startsWith("vps://")) {
    const storageKey = call.recordingUrl.slice("vps://".length);
    if (!/^telephony\/[a-f0-9-]{36}\/[a-f0-9-]{36}\.mp3$/i.test(storageKey)) throw new Error("RECORDING_NOT_LOCAL");
    return { bytes: await readPrivateFile(storageKey), contentType: "audio/mpeg", extension: "mp3" };
  }
  if (!/^https?:\/\//i.test(call.recordingUrl)) throw new Error("RECORDING_NOT_AVAILABLE");
  const { safeOutboundFetchBytes } = await import("@/lib/server/safe-fetch");
  const response = await safeOutboundFetchBytes(call.recordingUrl, { timeoutMs: 60_000, maxResponseBytes: RECORDING_MAX_BYTES }).catch((error) => {
    throw new Error(error instanceof Error && error.message === "OUTBOUND_RESPONSE_TOO_LARGE" ? "RECORDING_TOO_LARGE" : "RECORDING_FETCH_FAILED");
  });
  if (!response.ok || !response.bytes.length) throw new Error("RECORDING_FETCH_FAILED");
  const contentType = recordingContentType(response.headers.get("content-type"), response.finalUrl);
  const extension = contentType === "audio/wav" ? "wav" : contentType === "audio/ogg" ? "ogg" : contentType === "audio/mp4" ? "m4a" : contentType === "audio/webm" ? "webm" : "mp3";
  return { bytes: response.bytes, contentType, extension };
}

// Worker job (telephony.expireRecordings): clears recordingUrl for any call whose
// recordingExpiresAt has passed, following the exact shape of processExpiredExportFiles
// (src/lib/server/exports.ts) -- the row and its metadata (status/duration/transcript) stay,
// only the recording itself is dropped, so call history isn't lost, just the audio.
// WP07 (F04): BACKGROUND_JOB, disposition B -- worker-invoked recurring job, discovers expired
// recordings across every tenant at once.
export async function expireCallRecordings(limit = 100) {
  const due = await queryAsSystem<{ id: string }>(
    `select id, "recordingUrl" from "TelephonyCallLog" where "recordingUrl" is not null and "recordingExpiresAt" is not null and "recordingExpiresAt" <= $1 limit $2`,
    [new Date().toISOString(), limit],
  );
  for (const row of due) {
    if (typeof (row as any).recordingUrl === "string" && (row as any).recordingUrl.startsWith("vps://telephony/")) {
      await deletePrivateFile((row as any).recordingUrl.slice("vps://".length));
    }
    await executeAsSystem(`update "TelephonyCallLog" set "recordingUrl" = null where id = $1`, [row.id]);
  }
  return { processed: due.length };
}
