import { getRealtimePool } from "@/lib/db/pool";
import { findNotificationRecipients, readNotificationBatch, type NotificationReaderScope } from "@/lib/server/notification-reader";
import { parseRecordInvalidation, recordRealtimeRef, RECORD_INVALIDATION_CHANNEL } from "@/lib/server/realtime-record-refs";
import type { PoolClient } from "pg";

export type NotificationSubscriber = NotificationReaderScope & {
  send: (payload: unknown) => void;
  // Close this SSE stream so EventSource reconnects through auth and its unread snapshot.
  onResync: () => void;
};

const BATCH_SIZE = 100;
const MAX_PENDING = 1000;
const COALESCE_MS = 20;
const RECENT_TTL_MS = 60_000;
const subscribers = new Set<NotificationSubscriber>();
const pendingIds = new Set<string>();
const inFlightIds = new Set<string>();
const recentIds = new Map<string, number>();
const released = new WeakSet<PoolClient>();
let sharedClient: PoolClient | null = null;
let connecting: Promise<PoolClient> | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let flushing = false;
let generation = 0;
let reconnectDelay = 1000;
// Communications P2 WP-L: record-scoped invalidations (realtime-record-refs.ts) on the same shared
// connection. Coalesced per workspace; only opaque refs reach a browser, and only that workspace's.
const RECORD_COALESCE_MS = 250;
const MAX_PENDING_RECORD_REFS = 1000;
const MAX_REFS_PER_MESSAGE = 100;
const pendingRecordRefs = new Map<string, Set<string>>();
let pendingRecordRefCount = 0;
let recordFlushTimer: ReturnType<typeof setTimeout> | null = null;

function scopeKey(scope: NotificationReaderScope) {
  return JSON.stringify([scope.tenantId, scope.userId, !!scope.isPlatformAdmin]);
}

function discard(client: PoolClient) {
  client.removeListener("notification", handleNotification);
  if (released.has(client)) return;
  released.add(client);
  client.release(true);
}

function stopIfIdle() {
  if (subscribers.size) return;
  generation++;
  if (flushTimer) clearTimeout(flushTimer);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  flushTimer = reconnectTimer = null;
  if (recordFlushTimer) clearTimeout(recordFlushTimer);
  recordFlushTimer = null;
  pendingRecordRefs.clear();
  pendingRecordRefCount = 0;
  pendingIds.clear();
  recentIds.clear();
  if (sharedClient) discard(sharedClient);
  sharedClient = null;
}

function resyncSubscribers() {
  for (const subscriber of [...subscribers]) {
    try { subscriber.onResync(); } catch { subscribers.delete(subscriber); }
  }
  stopIfIdle();
}

function scheduleReconnect() {
  if (!subscribers.size || reconnectTimer || sharedClient) return;
  const delay = reconnectDelay;
  reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void ensureListening().catch(() => scheduleReconnect());
  }, delay);
  reconnectTimer.unref?.();
}

function connectionLost(client: PoolClient) {
  if (sharedClient !== client) return;
  sharedClient = null;
  generation++;
  pendingIds.clear();
  discard(client);
  resyncSubscribers();
  scheduleReconnect();
}

async function ensureListening(): Promise<PoolClient> {
  if (sharedClient) return sharedClient;
  if (connecting) return connecting;
  const version = generation;
  const attempt = (async () => {
    const client = await getRealtimePool().connect();
    client.on("notification", handleNotification);
    client.on("error", () => connectionLost(client));
    client.on("end", () => connectionLost(client));
    try {
      await client.query("listen crm_notifications");
      await client.query(`listen ${RECORD_INVALIDATION_CHANNEL}`);
      if (version !== generation || !subscribers.size) throw new Error("NOTIFICATION_LISTENER_SUPERSEDED");
      sharedClient = client;
      reconnectDelay = 1000;
      return client;
    } catch (error) {
      discard(client);
      throw error;
    }
  })();
  connecting = attempt;
  try { return await attempt; }
  finally { if (connecting === attempt) connecting = null; }
}

function scheduleFlush() {
  if (flushTimer || flushing || !pendingIds.size || !subscribers.size) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushNotifications();
  }, COALESCE_MS);
  flushTimer.unref?.();
}

function sendToWorkspace(tenantId: string, payload: unknown) {
  for (const subscriber of [...subscribers]) {
    if (subscriber.tenantId !== tenantId) continue;
    try { subscriber.send(payload); } catch { subscribers.delete(subscriber); }
  }
}

function flushRecordInvalidations() {
  recordFlushTimer = null;
  const work = [...pendingRecordRefs.entries()];
  pendingRecordRefs.clear();
  pendingRecordRefCount = 0;
  for (const [tenantId, refs] of work) {
    const list = [...refs];
    for (let offset = 0; offset < list.length; offset += MAX_REFS_PER_MESSAGE) {
      sendToWorkspace(tenantId, { type: "record_invalidated", refs: list.slice(offset, offset + MAX_REFS_PER_MESSAGE) });
    }
  }
}

function handleRecordInvalidation(payload: string | undefined) {
  const parsed = parseRecordInvalidation(payload);
  if (!parsed) return;
  // Nobody of that workspace is listening on this process: nothing to do.
  if (![...subscribers].some((subscriber) => subscriber.tenantId === parsed.tenantId)) return;
  let ref: string;
  try { ref = recordRealtimeRef(parsed.tenantId, parsed.entityType, parsed.entityId); } catch { return; }
  const refs = pendingRecordRefs.get(parsed.tenantId) ?? new Set<string>();
  if (!refs.has(ref)) {
    if (pendingRecordRefCount >= MAX_PENDING_RECORD_REFS) {
      // A burst bigger than one message is worth: every open timeline of that workspace refetches.
      refs.clear();
      pendingRecordRefs.delete(parsed.tenantId);
      sendToWorkspace(parsed.tenantId, { type: "record_resync" });
      return;
    }
    refs.add(ref);
    pendingRecordRefCount++;
  }
  pendingRecordRefs.set(parsed.tenantId, refs);
  if (!recordFlushTimer) {
    recordFlushTimer = setTimeout(flushRecordInvalidations, RECORD_COALESCE_MS);
    recordFlushTimer.unref?.();
  }
}

function handleNotification(message: { channel: string; payload?: string }) {
  if (message.channel === RECORD_INVALIDATION_CHANNEL) {
    if (subscribers.size) handleRecordInvalidation(message.payload);
    return;
  }
  if (message.channel !== "crm_notifications" || !message.payload || !subscribers.size) return;
  let id: unknown;
  try { id = JSON.parse(message.payload)?.id; } catch { return; }
  // Legacy full payloads and ID-only signals share this reader. No other field is trusted.
  if (typeof id !== "string" || !id.length || id.length > 128 || !/^[a-zA-Z0-9_-]+$/.test(id)) return;
  const last = recentIds.get(id);
  if (inFlightIds.has(id) || (last !== undefined && Date.now() - last < RECENT_TTL_MS)) return;
  if (pendingIds.size >= MAX_PENDING && !pendingIds.has(id)) {
    pendingIds.clear();
    resyncSubscribers();
    return;
  }
  pendingIds.add(id);
  scheduleFlush();
}

async function flushNotifications() {
  if (flushing || !subscribers.size) return;
  flushing = true;
  const version = generation;
  const ids = [...pendingIds].slice(0, BATCH_SIZE);
  ids.forEach(id => { pendingIds.delete(id); inFlightIds.add(id); });
  try {
    const recipients = await findNotificationRecipients(ids);
    if (version !== generation || !subscribers.size) return;
    const requested = new Set(ids);
    const interested = new Map<string, NotificationSubscriber[]>();
    for (const subscriber of subscribers) {
      const recipientKey = JSON.stringify([subscriber.tenantId, subscriber.userId]);
      const tabs = interested.get(recipientKey) ?? [];
      tabs.push(subscriber);
      interested.set(recipientKey, tabs);
    }
    const groups = new Map<string, { scope: NotificationReaderScope; ids: Set<string>; tabs: Set<NotificationSubscriber> }>();
    for (const recipient of recipients) {
      if (!requested.has(recipient.id)) continue;
      for (const subscriber of interested.get(JSON.stringify([recipient.tenantId, recipient.userId])) ?? []) {
        const key = scopeKey(subscriber);
        const group = groups.get(key) ?? { scope: subscriber, ids: new Set<string>(), tabs: new Set<NotificationSubscriber>() };
        group.ids.add(recipient.id);
        group.tabs.add(subscriber);
        groups.set(key, group);
      }
    }
    const work = [...groups.entries()];
    // Bound both batch size and concurrent authorized recipient reads. Tabs share each read.
    for (let offset = 0; offset < work.length; offset += 4) {
      await Promise.all(work.slice(offset, offset + 4).map(async ([key, group]) => {
        const rows = await readNotificationBatch(group.scope, [...group.ids]);
        if (version !== generation) return;
        for (const row of rows) {
          if (!group.ids.has(row.id) || row.userId !== group.scope.userId || row.tenantId !== group.scope.tenantId) continue;
          for (const subscriber of group.tabs) {
            if (!subscribers.has(subscriber) || scopeKey(subscriber) !== key) continue;
            try {
              subscriber.send({ id: row.id, type: row.data?.type || "notification", title: row.title, message: row.message, data: row.data, timestamp: row.createdAt });
            } catch { subscribers.delete(subscriber); }
          }
        }
      }));
    }
    // Do not negatively cache nonexistent IDs: a later real insert must still wake its reader.
    for (const recipient of recipients) if (requested.has(recipient.id)) recentIds.set(recipient.id, Date.now());
    while (recentIds.size > MAX_PENDING) recentIds.delete(recentIds.keys().next().value!);
  } catch {
    // The database is authoritative. Never fall back to content embedded in the broadcast.
    pendingIds.clear();
    resyncSubscribers();
  } finally {
    ids.forEach(id => inFlightIds.delete(id));
    flushing = false;
    stopIfIdle();
    scheduleFlush();
  }
}

export async function subscribeToNotifications(subscriber: NotificationSubscriber): Promise<() => void> {
  subscribers.add(subscriber);
  try { await ensureListening(); }
  catch (error) {
    subscribers.delete(subscriber);
    stopIfIdle();
    throw error;
  }
  return () => { subscribers.delete(subscriber); stopIfIdle(); };
}

export function realtimeSubscriberCount() { return subscribers.size; }
