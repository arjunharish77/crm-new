import { queryOne } from "@/lib/db/query";
import { getQueueByClass } from "@/lib/server/job-queue";
import { QUEUE_NAME_BY_CLASS, type JobQueueClass } from "@/lib/server/job-registry";
import { getFileStorageDriver, storageRoot } from "@/lib/storage/file-storage";
import { probeS3Bucket } from "@/lib/storage/s3-storage";
import { listWebhooksForTenant, getTelephonySettingsForTenant } from "@/lib/server/crm";
import { listCommunicationProvidersForTenant } from "@/lib/server/communications";
import { promises as fs } from "fs";
import { redactForLog } from "@/lib/log-redaction";
import { isModelScoringEnabled } from "@/lib/server/platform-modules";
import { CALL_FAILURES_SQL, FAILURE_WINDOW, callFailuresMessage, failedWords, recentFailures } from "@/lib/server/recent-failures";

type TenantUser = {
  id: string;
  tenantId: string | null;
  role?: { permissions?: any } | string | null;
};

export type ConnectorHealthStatus = "ok" | "degraded" | "error" | "not_configured";

export type ConnectorHealthCheck = {
  key: string;
  label: string;
  status: ConnectorHealthStatus;
  detail?: string;
  latencyMs?: number;
};

async function timed<T>(fn: () => Promise<T>): Promise<{ result: T; latencyMs: number }> {
  const start = Date.now();
  const result = await fn();
  return { result, latencyMs: Date.now() - start };
}

// What an admin of a workspace reads (owner, 27 Dec 2026): which part it is and what to do, never a server's folder,
// address or setting. Those go to the server log and to the platform admin's own health page.
const TELL_SUPPORT = "Tell your CRM support team if this lasts longer than a few minutes.";
const FAILED = `It isn't answering now. ${TELL_SUPPORT}`;
const NOT_ON_SERVER = "Not set up on the server. Your CRM support team can do this.";

function failed(key: string, label: string, error: unknown): ConnectorHealthCheck {
  console.error("Connection health check failed", key, redactForLog(error));
  return { key, label, status: "error", detail: FAILED };
}

async function checkDatabase(): Promise<ConnectorHealthCheck> {
  const [key, label] = ["database", "Database"];
  try {
    const { result, latencyMs } = await timed(() => queryOne<{ ok: number }>("select 1 as ok"));
    return result?.ok === 1 ? { key, label, status: "ok", latencyMs } : failed(key, label, new Error("Unexpected response"));
  } catch (error) {
    return failed(key, label, error);
  }
}

// WP10 (F18): FOUR independent BullMQ queues now (realtime/operational/heavy/ml -- see
// job-registry.ts), each with its own Worker concurrency budget, so this reports each queue's own
// backlog/failure counts separately -- a large "waiting" count on the heavy queue (e.g.
// mid-import) is expected and not itself a problem, whereas the same on the realtime queue means
// dispatch-critical work is backed up.
const QUEUE_HEALTH_LABEL_BY_CLASS: Record<JobQueueClass, string> = {
  realtime: "Messages and reminders",
  operational: "Automations and campaigns",
  heavy: "Imports, exports and reports",
  ml: "Scoring in the background",
};
const QUEUE_HEALTH_CLASSES: JobQueueClass[] = ["realtime", "operational", "heavy", "ml"];

async function checkRedisAndQueue(): Promise<[ConnectorHealthCheck, ...ConnectorHealthCheck[]]> {
  const queueChecksNotConfigured = () =>
    QUEUE_HEALTH_CLASSES.map(
      (queueClass): ConnectorHealthCheck => ({
        key: `worker_queue_${queueClass}`,
        label: QUEUE_HEALTH_LABEL_BY_CLASS[queueClass],
        status: "not_configured",
        detail: NOT_ON_SERVER,
      }),
    );
  if (!process.env.REDIS_URL) {
    return [{ key: "redis", label: "Background work", status: "not_configured", detail: NOT_ON_SERVER }, ...queueChecksNotConfigured()];
  }
  try {
    const queues = QUEUE_HEALTH_CLASSES.map((queueClass) => ({ queueClass, queue: getQueueByClass(queueClass) }));
    const { result: redisClient, latencyMs: connectLatencyMs } = await timed(() => queues[0].queue.client);
    // BullMQ >= 5.7x types queue.client as its adapter-neutral IRedisClient, which does not
    // declare ping(). A GET of a key that never exists is an equally real round trip and is
    // part of that interface for every adapter.
    const { latencyMs: pingLatencyMs } = await timed(() => redisClient.get("crm:connector-health:ping"));
    const redisCheck: ConnectorHealthCheck = { key: "redis", label: "Background work", status: "ok", latencyMs: connectLatencyMs + pingLatencyMs };

    const allCounts = await Promise.all(queues.map(({ queue }) => queue.getJobCounts("waiting", "active", "completed", "failed", "delayed")));
    const queueChecks: ConnectorHealthCheck[] = queues.map(({ queueClass }, index) => {
      const counts = allCounts[index];
      return {
        key: `worker_queue_${queueClass}`,
        label: QUEUE_HEALTH_LABEL_BY_CLASS[queueClass],
        status: (counts.failed ?? 0) > 0 ? "degraded" : "ok",
        // No figures: these queues work for every workspace of the CRM, and the platform's Jobs page has them.
        detail: (counts.failed ?? 0) > 0 ? "Some work failed. Your CRM support team can see it and run it again." : undefined,
      };
    });
    return [redisCheck, ...queueChecks];
  } catch (error) {
    return [
      failed("redis", "Background work", error),
      ...QUEUE_HEALTH_CLASSES.map(
        (queueClass): ConnectorHealthCheck => ({ key: `worker_queue_${queueClass}`, label: QUEUE_HEALTH_LABEL_BY_CLASS[queueClass], status: "error", detail: FAILED }),
      ),
    ];
  }
}

async function checkMlService(): Promise<ConnectorHealthCheck> {
  const [key, label] = ["ml_service", "Scoring that learns from results"];
  if (!isModelScoringEnabled()) return { key, label, status: "not_configured", detail: "Switched off for this CRM." };
  const url = process.env.ML_SERVICE_URL;
  if (!url) return { key, label, status: "not_configured", detail: NOT_ON_SERVER };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const { result: response, latencyMs } = await timed(() =>
      fetch(`${url.replace(/\/$/, "")}/health`, { signal: controller.signal }),
    );
    return response.ok ? { key, label, status: "ok", latencyMs } : failed(key, label, new Error(`HTTP ${response.status}`));
  } catch (error) {
    return failed(key, label, error);
  } finally {
    clearTimeout(timeout);
  }
}

// Local driver gets a real write-access probe; S3 gets a HeadBucket probe (bucket reachable with
// these credentials; never lists or reads objects).
async function checkStorage(): Promise<ConnectorHealthCheck> {
  const [key, label] = ["storage", "File storage"];
  try {
    if (getFileStorageDriver() === "s3") await probeS3Bucket();
    else {
      const root = storageRoot();
      await fs.mkdir(root, { recursive: true });
      await fs.access(root, fs.constants.W_OK);
    }
    return { key, label, status: "ok", detail: "Files can be saved and opened." };
  } catch (error) {
    return failed(key, label, error);
  }
}

// Messaging/telephony/webhook connectors don't have cheap external liveness probes (most
// transactional-message providers have no no-op healthcheck endpoint, and this dashboard
// shouldn't burn provider API quota just to render a status page), so these report whether a provider is set up and
// switched on, and how the last 24 hours of real calls, messages and deliveries went.
async function recentTrouble(tenantId: string | null, sql: string, args: unknown[] = []) {
  if (!tenantId) return null;
  try {
    return recentFailures(await queryOne<Record<string, unknown>>(sql, [tenantId, ...args]));
  } catch (error) {
    // The page still says whether it is set up.
    console.error("Connection health: recent failures could not be read", redactForLog(error));
    return null;
  }
}

const MESSAGE_FAILURES_SQL = `select count(*) filter (where status in ('FAILED', 'UNKNOWN_ACCEPTANCE'))::int as failed, count(*) filter (where status = 'SENT')::int as succeeded, count(*) filter (where status = 'UNKNOWN_ACCEPTANCE')::int as unclear
  from "CommunicationOutbox" where "tenantId" = $1 and channel = $2 and status in ('FAILED', 'SENT', 'UNKNOWN_ACCEPTANCE') and "updatedAt" > now() - ${FAILURE_WINDOW}`;
const WEBHOOK_FAILURES_SQL = `select count(*) filter (where status = 'FAILED')::int as failed, count(*) filter (where status = 'DELIVERED')::int as succeeded
  from "WebhookOutbox" where "tenantId" = $1 and "subscriptionId" is not null and status in ('FAILED', 'DELIVERED') and "updatedAt" > now() - ${FAILURE_WINDOW}`;

async function checkCommunicationChannels(user: TenantUser): Promise<ConnectorHealthCheck[]> {
  const providers = await listCommunicationProvidersForTenant(user);
  return Promise.all((["EMAIL", "WHATSAPP", "SMS"] as const).map(async (channel) => {
    const configured = providers.filter((provider: any) => provider.channel === channel);
    const active = configured.find((provider: any) => provider.isActive);
    const label = channel === "EMAIL" ? "Email" : channel === "WHATSAPP" ? "WhatsApp" : "SMS";
    if (!configured.length) return { key: `channel_${channel.toLowerCase()}`, label, status: "not_configured" as const };
    const trouble = active ? await recentTrouble(user.tenantId, MESSAGE_FAILURES_SQL, [channel]) : null;
    if (trouble) {
      return { key: `channel_${channel.toLowerCase()}`, label, status: "degraded" as const, detail: `${trouble.failed} of ${trouble.total} messages ${failedWords(trouble)} in the last 24 hours.` };
    }
    return {
      key: `channel_${channel.toLowerCase()}`,
      label,
      status: active ? ("ok" as const) : ("degraded" as const),
      detail: active ? `Sent with ${active.name || active.providerType}` : "Set up, but switched off",
    };
  }));
}

async function checkTelephony(user: TenantUser): Promise<ConnectorHealthCheck> {
  let settings: any;
  try {
    settings = await getTelephonySettingsForTenant(user);
  } catch (error) {
    // A disabled Telephony module is a deliberate platform-admin choice, not a connector fault.
    if (error instanceof Error && error.message === "MODULE_DISABLED:TELEPHONY") {
      return { key: "telephony", label: "Phone system", status: "not_configured", detail: "Calling is switched off for this workspace" };
    }
    throw error;
  }
  if (!settings.config?.provider) return { key: "telephony", label: "Phone system", status: "not_configured" };
  const trouble = settings.isActive ? await recentTrouble(user.tenantId, CALL_FAILURES_SQL) : null;
  if (trouble) return { key: "telephony", label: "Phone system", status: "degraded", detail: callFailuresMessage(trouble) };
  return {
    key: "telephony",
    label: "Phone system",
    status: settings.isActive ? "ok" : "degraded",
    detail: settings.isActive ? `Connected to ${providerName(settings.config.provider)}` : "Set up, but switched off",
  };
}

async function checkWebhooks(user: TenantUser): Promise<ConnectorHealthCheck> {
  let webhooks: any[];
  try {
    webhooks = await listWebhooksForTenant(user);
  } catch (error) {
    if (error instanceof Error && error.message === "MODULE_DISABLED:DATA_PLATFORM") {
      return { key: "webhooks", label: "Webhooks", status: "not_configured", detail: "Integrations are switched off for this workspace" };
    }
    throw error;
  }
  if (!webhooks.length) return { key: "webhooks", label: "Webhooks", status: "not_configured" };
  const activeCount = webhooks.filter((wh) => wh.isActive).length;
  const trouble = activeCount ? await recentTrouble(user.tenantId, WEBHOOK_FAILURES_SQL) : null;
  if (trouble) return { key: "webhooks", label: "Webhooks", status: "degraded", detail: `${trouble.failed} of ${trouble.total} deliveries failed in the last 24 hours.` };
  return {
    key: "webhooks",
    label: "Webhooks",
    status: activeCount > 0 ? "ok" : "degraded",
    detail: `${activeCount} of ${webhooks.length} switched on`,
  };
}

const providerName = (value: unknown) => String(value).replace(/^./, (letter) => letter.toUpperCase());

export async function getConnectorHealthForTenant(user: TenantUser): Promise<ConnectorHealthCheck[]> {
  const [database, redisAndQueues, mlService, storage, channels, telephony, webhooks] = await Promise.all([
    checkDatabase(),
    checkRedisAndQueue(),
    checkMlService(),
    checkStorage(),
    checkCommunicationChannels(user),
    checkTelephony(user),
    checkWebhooks(user),
  ]);
  return [database, ...redisAndQueues, mlService, storage, ...channels, telephony, webhooks];
}
