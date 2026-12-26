-- WhatsApp: template and number settings, who is waiting for a reply, the kind of each Meta event, and the
-- indexes of the WhatsApp log and reports and of two security pages. Owner decisions W12 to W17 of
-- 25 Dec 2026 (docs/crm/WHATSAPP_DESIGN.md) and the owner's answers of 25 and 26 Dec 2026.
--
-- Six new columns, seven indexes, and one update that fills "waitingSince" for the chats that exist. No
-- column is changed or removed and no row is deleted. The columns are empty or a constant for the rows that
-- exist, so no table is rewritten; an older image ignores them, and a rollback leaves them unused.
--
--   "WhatsAppTemplate"."legacyBlanks"      true for a template that was there before this release: everyone
--                                          can still change its values, until an admin saves it once. New
--                                          code writes false for every template it adds.
--   "WhatsAppTemplate"."numberIds"         null: usable on every number of its account. An array of
--                                          "WhatsAppNumber" ids: only on those.
--   "WhatsAppNumber"."teamIds"             null: open to everyone with WhatsApp access. An array of "Team"
--                                          ids: only those teams (and workspace admins) start chats from it.
--   "WhatsAppNumber"."defaultForTeamIds"   the teams whose new chats start from this number.
--   "WhatsAppConversation"."waitingSince"  the customer's own time of their first message that reached us
--                                          after the last reply of a person that didn't fail. Null: nobody
--                                          is waiting. Kept by syncWaiting (src/lib/server/whatsapp/waiting.ts).
--   "WhatsAppWebhookEvent"."kind"          what kind of event Meta sent, as short words from a fixed list in
--                                          the code (src/lib/whatsapp/connection-log.ts). Never a message, a
--                                          name or a number. Null: stored before this column.
--
-- Each index is built inside the runner's transaction, so writes to its table wait while it is built. The
-- WhatsApp tables hold only the pilot's rows in production (first used 25 Dec 2026). "AuditLog" is the one
-- large table: if it has grown past a few million rows by the release, build that index beforehand with
-- CREATE INDEX CONCURRENTLY under the same name (as 0194 and 0204); this file then finds it in place.
--
-- Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---- Template and number settings ------------------------------------------------------------------------

alter table public."WhatsAppTemplate" add column if not exists "legacyBlanks" boolean not null default true;
alter table public."WhatsAppTemplate" add column if not exists "numberIds" jsonb check ("numberIds" is null or jsonb_typeof("numberIds") = 'array');
alter table public."WhatsAppNumber" add column if not exists "teamIds" jsonb check ("teamIds" is null or jsonb_typeof("teamIds") = 'array');
alter table public."WhatsAppNumber" add column if not exists "defaultForTeamIds" jsonb not null default '[]'::jsonb check (jsonb_typeof("defaultForTeamIds") = 'array');

-- ---- The kind of each event from Meta --------------------------------------------------------------------

alter table public."WhatsAppWebhookEvent" add column if not exists "kind" text;

-- ---- Who is waiting for a reply --------------------------------------------------------------------------

alter table public."WhatsAppConversation" add column if not exists "waitingSince" timestamptz;

-- The Waiting list: the customer who has waited longest first, a page at a time
-- (src/lib/server/whatsapp/inbox.ts). Holds only the chats where someone is waiting.
-- migration-lint: allow index-on-existing-table: serves the inbox's Waiting for a reply list, oldest first; partial (only waiting chats), and the table holds only the pilot's chats in production.
create index if not exists "WhatsAppConversation_tenant_waiting" on public."WhatsAppConversation" ("tenantId", "waitingSince", id) where "waitingSince" is not null;

-- The chats that exist: the same rule as syncWaiting. An answer is a person's reply that didn't fail
-- (source USER) and isn't the test send of a campaign; a customer's message is unanswered when it reached us ("createdAt") after the last answer
-- was written ("occurredAt"); the wait counts from the customer's own time of the first such message.
-- Both are filtered aggregates over the chat's own messages (not a bare min() or max(), which PostgreSQL
-- may answer by walking every message of the workspace in time order).
update public."WhatsAppConversation" c
   set "waitingSince" = v.since
  from (
    select x.id, x."tenantId",
           (select min(i."occurredAt") filter (where i.direction = 'IN' and i."createdAt" > a.at)
              from public."WhatsAppMessage" i
             cross join (select coalesce(max(s."occurredAt") filter (where s.direction = 'OUT' and s.source = 'USER' and s.status <> 'FAILED' and s."templateSnapshot" -> 'campaignTest' is null), '-infinity'::timestamptz) as at
                           from public."WhatsAppMessage" s where s."tenantId" = x."tenantId" and s."conversationId" = x.id) a
             where i."tenantId" = x."tenantId" and i."conversationId" = x.id) as since
      from public."WhatsAppConversation" x
     where x."lastInboundAt" is not null and x."waitingSince" is null
  ) v
 where c.id = v.id and c."tenantId" = v."tenantId" and v.since is not null;

-- ---- Indexes ---------------------------------------------------------------------------------------------

-- Communications > WhatsApp log: every message of the workspace, newest first, a page at a time, each page
-- starting where the last one ended (src/lib/server/whatsapp/message-log.ts). Also the date range of every
-- WhatsApp report (src/lib/server/whatsapp/reports.ts: where "tenantId" = $1 and "occurredAt" in the dates).
-- migration-lint: allow index-on-existing-table: serves the WhatsApp log page and the WhatsApp reports' date range; the table holds only the pilot's messages in production.
create index if not exists "WhatsAppMessage_tenant_time" on public."WhatsAppMessage" ("tenantId", "occurredAt" desc, id desc);

-- Settings > WhatsApp > Connection log: one connection's events from Meta, newest first, a page at a time
-- (src/lib/server/whatsapp/connection-log.ts). A busy number gets an event for every message and delivery update.
-- migration-lint: allow index-on-existing-table: serves the Connection log's list of Meta's events for one connection; the table holds 30 days of the pilot's events in production.
create index if not exists "WhatsAppWebhookEvent_connection_received" on public."WhatsAppWebhookEvent" ("connectionId", "receivedAt" desc);

-- Settings > Security > Sign-in activity: the workspace's sign-ins in a date range, newest first, their
-- count and the sign-ins per day (src/lib/server/sign-in-activity.ts: where "tenantId" = $1 and
-- "createdAt" in the range). Today only ("tenantId") is indexed, so the range is filtered row by row.
-- migration-lint: allow index-on-existing-table: serves the Sign-in activity page's list, count and daily chart; "UserSession" has one row per sign-in and is small.
create index if not exists "UserSession_tenant_created" on public."UserSession" ("tenantId", "createdAt" desc);

-- Settings > Security > Export activity: the workspace's exports in a date range, newest first, and their
-- totals (src/lib/server/export-activity.ts: where "tenantId" = $1 and "queuedAt" in the range). The two
-- existing indexes start with the module or the person, so neither serves "every export of the workspace".
-- migration-lint: allow index-on-existing-table: serves the Export activity page's list and totals; "ExportRequest" has one row per export and is small.
create index if not exists "ExportRequest_tenant_queued" on public."ExportRequest" ("tenantId", "queuedAt" desc);

-- Sign-in activity: failed sign-ins and lockouts in a date range (action = any('LOGIN_FAILED', ...)).
-- Export activity: every download of an export file (action = 'DOWNLOAD') and the direct downloads.
-- WhatsApp connection log: a connection's health changes (action = 'WHATSAPP_CONNECTION_HEALTH_CHANGED').
-- The existing ("tenantId", action) index finds the action but then reads every line of it, of any date.
-- migration-lint: allow index-on-existing-table: serves the Sign-in activity and Export activity pages' reads by action and date; build beforehand with CREATE INDEX CONCURRENTLY under this name if "AuditLog" is large at release.
create index if not exists "AuditLog_tenant_action_created" on public."AuditLog" ("tenantId", action, "createdAt");

-- Export activity: whether an export was the file of a scheduled report, and the downloads of that
-- email's file, asked for each export on the page (where "tenantId" = $1 and "exportRequestId" = <export>).
-- migration-lint: allow index-on-existing-table: serves the Export activity page's "scheduled" mark and download counts; "ReportEmailDelivery" has one row per scheduled email and is small.
create index if not exists "ReportEmailDelivery_tenant_export" on public."ReportEmailDelivery" ("tenantId", "exportRequestId");
