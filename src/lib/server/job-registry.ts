// WP10 follow-up (F18 item 4/6): a formal job registry -- the single source of truth this audit
// finding explicitly called out as missing. Before this file, a job's name/queue class lived in
// THREE places that had to be kept in sync by hand: worker.ts's `realtimeJobs`/`backgroundJobs`
// `as const` arrays (which also implicitly defined "recurring or not"), job-queue.ts's separate
// `CrmJobName` string-union type, and each dynamically-enqueued job's own ad hoc `enqueue*`
// function (which encoded "which queue does this go on" as a hardcoded `getCrmQueue()` call with
// no name/class-consistency check against anything else). This file replaces all three with one
// typed object: every job name this app knows about, its workload class, whether it recurs on a
// timer, and whether a single invocation is scoped to one tenant (vs. a scan across many tenants'
// rows in one processor call -- see the `isTenantScoped: false` comments below for why that
// distinction matters for fairness scheduling in job-fairness.ts).
//
// This module is intentionally dependency-free (no imports of `bullmq`, Postgres, or any business
// logic) so it can be imported from job-queue.ts (enqueue-time routing), scripts/worker.ts
// (processor wiring), and the platform-admin dead-letter API without pulling in the worker
// process's full business-logic dependency graph. The actual processor FUNCTIONS still live in
// scripts/worker.ts, which is the one place that legitimately needs to import all of
// automations/reports/scoring/etc. -- but this registry is what worker.ts builds its per-class
// job lists FROM, and job-queue.ts uses it to look up which queue a dynamically-enqueued job name
// belongs to, so the class-to-queue-name mapping (and every job's classification) now has exactly
// one place to change.

// WP10 follow-up: FOUR workload classes instead of the two ("realtime"/"background") shipped in
// the first WP10 pass -- this is the audit's own original ask (job-contract-design section, WP10
// item 4): "realtime/communication, operational-automation, export/import/report, and ML workload
// classes with separate concurrency budgets." "background" is retired as a class name; every job
// that used to be lumped into it is reclassified below into "operational", "heavy", or "ml".
export type JobQueueClass = "realtime" | "operational" | "heavy" | "ml";

export interface JobRegistryEntry {
  /** BullMQ job name -- matches the registry key (kept as a field too so an entry is self-describing when iterated via Object.values). */
  readonly name: string;
  readonly queueClass: JobQueueClass;
  /** True for a job worker.ts registers as a BullMQ repeatable job (a fixed-interval timer tick). False for a job that's only ever dynamically enqueued in response to a specific user/tenant action (exports/imports/scoring recompute). */
  readonly isRecurring: boolean;
  /** Optional per-job override of the recurring interval, in ms. Undefined means "use worker.ts's shared repeatMs() default (WORKER_REPEAT_MS, 60s otherwise)" -- no job needs a different cadence today, but this keeps the registry able to express one without another shape change. */
  readonly repeatMs?: number;
  /**
   * True when a SINGLE invocation of this job's processor does work for exactly one tenant (and
   * that tenant is known from the job's own data payload -- e.g. exports.process's
   * `{ tenantId, exportRequestId }`). False for every recurring "scan tick" job (e.g.
   * reports.processSchedules, automation.processDue) -- those each pull a bounded batch of due
   * rows *across all tenants* in one processor call, so there is no single tenant to attribute a
   * fairness-counter slot to at the whole-invocation level. This flag is exactly what
   * job-fairness.ts's per-tenant concurrency cap depends on: it is only meaningful, and only
   * applied, to isTenantScoped jobs on the "heavy" queue class (see scripts/worker.ts).
   */
  readonly isTenantScoped: boolean;
  readonly description: string;
}

function makeRegistry<T extends Record<string, JobRegistryEntry>>(registry: T): T {
  return registry;
}

// --- realtime: unchanged from the first WP10 pass -- everything directly on a counselor- or
// lead-facing dispatch path (an outbound message, a webhook delivery, a task reminder/escalation
// actually due now, or an NBA recommendation feeding a live UI). ---
const realtimeEntries = makeRegistry({
  "communications.processDue": {
    name: "communications.processDue",
    queueClass: "realtime",
    isRecurring: true,
    isTenantScoped: false,
    description: "Drains the due communication outbox (processCommunicationOutbox) across all tenants.",
  },
  // Communications P1 WP-9: committed provider events -> platform message state, suppression, quarantine.
  "communications.projectProviderEvents": {
    name: "communications.projectProviderEvents", queueClass: "realtime", isRecurring: true,
    repeatMs: 5_000, isTenantScoped: false,
    description: "Projects committed provider events (comm.provider_event_inbox) onto platform and tenant messages: state, suppression, quarantine. Batches of 500 looped within a 4.5 s budget per tick (WP-3P F5).",
  },
  // WhatsApp (22 Dec 2026): the web app sends and processes at once; these pick up what it couldn't finish.
  "whatsapp.sendDue": {
    name: "whatsapp.sendDue", queueClass: "realtime", isRecurring: true, repeatMs: 5_000, isTenantScoped: false,
    description: "Sends WhatsApp messages that are due (retries, automations, interrupted requests) and closes sends whose answer was lost.",
  },
  "whatsapp.processEvents": {
    name: "whatsapp.processEvents", queueClass: "realtime", isRecurring: true, repeatMs: 5_000, isTenantScoped: false,
    description: "Processes stored WhatsApp webhook events (messages, delivery updates, template changes) and removes old ones.",
  },
  // Communications P2 WP-L: tenant message lifecycle -> timeline activities and nested history.
  "communications.syncMessageTimelines": {
    name: "communications.syncMessageTimelines", queueClass: "realtime", isRecurring: true,
    repeatMs: 5_000, isTenantScoped: false,
    description: "Projects tenant message status changes and missed provider events onto timeline activities and their nested history (Communications P2 WP-L).",
  },
  // Communications P1 WP-5: expires due platform message intents (UNKNOWN_ACCEPTANCE included), at most 200 per run.
  "communications.expirePlatformIntents": {
    name: "communications.expirePlatformIntents", queueClass: "realtime", isRecurring: true,
    repeatMs: 30_000, isTenantScoped: false,
    description: "Expires due platform message intents and clears their sealed payloads (Communications P1 WP-5).",
  },
  "webhooks.processOutbox": {
    name: "webhooks.processOutbox",
    queueClass: "realtime",
    isRecurring: true,
    isTenantScoped: false,
    description: "Drains the due webhook outbox (processWebhookOutbox) across all tenants.",
  },
  "tasks.processReminders": {
    name: "tasks.processReminders",
    queueClass: "realtime",
    isRecurring: true,
    isTenantScoped: false,
    description: "Sends due task reminders across all tenants.",
  },
  "tasks.processReminderEscalations": {
    name: "tasks.processReminderEscalations",
    queueClass: "realtime",
    isRecurring: true,
    isTenantScoped: false,
    description: "Escalates overdue task reminders across all tenants.",
  },
  "tasks.processSlaBreaches": {
    name: "tasks.processSlaBreaches",
    queueClass: "realtime",
    isRecurring: true,
    isTenantScoped: false,
    description: "Flags task SLA breaches across all tenants.",
  },
  "nba.processScheduledRefresh": {
    name: "nba.processScheduledRefresh",
    queueClass: "realtime",
    isRecurring: true,
    isTenantScoped: false,
    description: "Refreshes due Next Best Action recommendations across all tenants.",
  },
});

// --- operational: recurring background-automation work that is not itself heavy (no bulk
// export/import/report generation, no ML training/inference) and is not on the realtime dispatch
// path either -- automations, journeys, data quality, marketplace sync, telephony/retention
// housekeeping, case SLA/analytics, metrics rollups. ---
const operationalEntries = makeRegistry({
  // Away from the realtime queue (25 Dec 2026): a few 100 MB files at once would hold up email there.
  "whatsapp.fetchFiles": {
    name: "whatsapp.fetchFiles", queueClass: "operational", isRecurring: true, repeatMs: 15_000, isTenantScoped: false,
    description: "Copies files customers sent on WhatsApp from Meta, for the ones the web app didn't finish right after they arrived.",
  },
  "notifications.processPlatformAlerts": {
    name: "notifications.processPlatformAlerts", queueClass: "operational", isRecurring: true,
    repeatMs: 5_000, isTenantScoped: false,
    description: "Delivers bounded, committed CRM platform-admin notification intents from the domain outbox.",
  },
  "automation.processDue": {
    name: "automation.processDue",
    queueClass: "operational",
    isRecurring: true,
    isTenantScoped: false,
    description: "Runs due workflow-automation jobs across all tenants.",
  },
  "automation.processEventBacklog": {
    name: "automation.processEventBacklog",
    queueClass: "operational",
    isRecurring: true,
    // A queued event waits at most about 15 s beyond its turn.
    repeatMs: 15_000,
    isTenantScoped: false,
    description: "Runs automation events queued above a workspace's per-minute limit (processAutomationEventBacklog), in order, taking turns between tenants.",
  },
  "tasks.processOverdue": {
    name: "tasks.processOverdue",
    queueClass: "operational",
    isRecurring: true,
    isTenantScoped: false,
    description: "Runs overdue-task automations across all tenants.",
  },
  "journeys.processEnrollmentRefresh": {
    name: "journeys.processEnrollmentRefresh",
    queueClass: "operational",
    isRecurring: true,
    isTenantScoped: false,
    description: "Refreshes due marketing-journey enrollments across all tenants.",
  },
  "marketing.continueCampaignLaunches": {
    name: "marketing.continueCampaignLaunches",
    queueClass: "operational",
    isRecurring: true,
    isTenantScoped: false,
    description: "Continues campaign launches that didn't finish in their request, as the person who launched (§8 #24).",
  },
  "journeys.alertDegraded": {
    name: "journeys.alertDegraded",
    queueClass: "operational",
    isRecurring: true,
    isTenantScoped: false,
    repeatMs: 60 * 60_000,
    description: "Tells a journey's creator once a week while its steps fail or its messages aren't delivered, in all tenants.",
  },
  "dataQuality.processScheduledScan": {
    name: "dataQuality.processScheduledScan",
    queueClass: "operational",
    isRecurring: true,
    isTenantScoped: false,
    description: "Runs scheduled data-quality scans across all tenants.",
  },
  "marketplace.processAppDeliveries": {
    name: "marketplace.processAppDeliveries",
    queueClass: "operational",
    isRecurring: true,
    isTenantScoped: false,
    description: "Delivers pending marketplace app events across all tenants.",
  },
  "marketplace.processAppSyncs": {
    name: "marketplace.processAppSyncs",
    queueClass: "operational",
    isRecurring: true,
    isTenantScoped: false,
    description: "Runs due marketplace app syncs across all tenants.",
  },
  "telephony.expireRecordings": {
    name: "telephony.expireRecordings",
    queueClass: "operational",
    isRecurring: true,
    isTenantScoped: false,
    description: "Expires call recordings past retention across all tenants.",
  },
  "retention.enforce": {
    name: "retention.enforce",
    queueClass: "operational",
    isRecurring: true,
    isTenantScoped: false,
    description: "Enforces data-retention policies across all tenants.",
  },
  // MCP (26 Dec 2026).
  // Audit of January 2027, ATK-03.
  "entries.held": {
    name: "entries.held", queueClass: "operational", isRecurring: true, repeatMs: 15_000, isTenantScoped: false,
    description: "Messages and calls above a workspace's daily number of public entries without a code: sends on or drops what an admin decided about many at once, and drops what nobody decided on within 72 hours (lib/server/entry-held.ts).",
  },
  "mcp.upkeep": {
    name: "mcp.upkeep",
    queueClass: "operational",
    isRecurring: true,
    repeatMs: 6 * 60 * 60 * 1000,
    isTenantScoped: false,
    description: "AI apps and agents: closes requests nobody confirmed, removes used-up codes, ended passes and year-old read entries, reminds people of agents about to end, and reads the server addresses ChatGPT publishes (mcp/daily.ts).",
  },
  // Email problems told to Super Admins (28 Dec 2026).
  "communications.emailAlerts": {
    name: "communications.emailAlerts", queueClass: "operational", isRecurring: true, repeatMs: 5 * 60_000, isTenantScoped: false,
    description: "Checks if email can leave and tells Super Admins in the CRM when something stays wrong, and when it is solved (lib/server/email-alerts.ts).",
  },
  "targets.refresh": {
    name: "targets.refresh", queueClass: "operational", isRecurring: true, repeatMs: 5 * 60_000, isTenantScoped: false,
    description: "Counts the running weeks and months of every target, gives and takes back the points of its steps, and closes the ones that are over (lib/server/targets/refresh.ts).",
  },
  "internalTickets.sweep": {
    name: "internalTickets.sweep", queueClass: "operational", isRecurring: true, repeatMs: 60_000, isTenantScoped: false,
    description: "Internal tickets: warnings before a deadline, missed deadlines, closing after \"resolved\", approval reminders, sharing out tickets nobody has, and files that were never sent (lib/server/internal-tickets/jobs.ts).",
  },
  "portals.sweep": {
    name: "portals.sweep", queueClass: "operational", isRecurring: true, repeatMs: 60_000, isTenantScoped: false,
    description: "Portals: tells people what changed about what they sent in, tries again what couldn't be written to the CRM, asks the virus scanner, reminds of unfinished forms, checks web addresses and clears what is over (lib/server/portals/watch.ts).",
  },
  "portalPayments.sweep": {
    name: "portalPayments.sweep", queueClass: "operational", isRecurring: true, repeatMs: 60_000, isTenantScoped: false,
    description: "Portal payments: asks the gateways about payments that are still open, sends and follows refunds, says that a fee is late, compares with the gateways once a day and passes on news that wasn't told yet (lib/server/portals/payments/sweep.ts).",
  },
  "leadSources.sweep": {
    name: "leadSources.sweep", queueClass: "operational", isRecurring: true, repeatMs: 60_000, isTenantScoped: false,
    description: "Lead sources: makes leads of what came in and wasn't done at once, works off the files of agencies, looks for missed Meta leads once an hour, reads what the ads cost, and clears used sign-in links (lib/server/capture/sweep.ts).",
  },
  "bookings.sweep": {
    name: "bookings.sweep", queueClass: "operational", isRecurring: true, repeatMs: 60_000, isTenantScoped: false,
    description: "Booking pages: sends reminders, offers a booked call when its time comes, closes bookings nobody closed after two days, and removes codes and links that ended (lib/server/booking/sweep.ts).",
  },
  "adResults.sweep": {
    name: "adResults.sweep", queueClass: "operational", isRecurring: true, repeatMs: 60_000, isTenantScoped: false,
    description: "Results of the ads: finds leads that reached a chosen status or stage, tells Meta and Google, tries again what failed and asks Google later what it counted (lib/server/capture/results-send.ts).",
  },
  "housekeeping.run": {
    name: "housekeeping.run",
    queueClass: "operational",
    isRecurring: true,
    repeatMs: 6 * 60 * 60 * 1000,
    isTenantScoped: false,
    description: "Removes ended sessions, used reset links, old idempotency keys, old failed-job records, old webhook and app deliveries and month-old voice bot test calls, ended codes of visitors, held messages and calls half a year after the decision, steps of form visits older than 180 days and record history older than 400 days, clears the rows of imports that failed, were rejected or were cancelled 14 days ago, and closes voice bot conversations that were never reported (round-2 plan B14; rules in housekeeping.ts).",
  },
  "workspaceLinks.check": {
    name: "workspaceLinks.check", queueClass: "operational", isRecurring: true, repeatMs: 24 * 60 * 60 * 1000, isTenantScoped: false,
    description: "Once a day: looks for records that point at a record of another workspace, and reports them. It changes nothing (lib/server/workspace-links.ts).",
  },
  "firstCalls.advance": {
    name: "firstCalls.advance", queueClass: "realtime", isRecurring: true, repeatMs: 5_000, isTenantScoped: false,
    description: "Moves first calls on: countdowns that ran out, the next person to ask, tries that are due and leads that waited for working time (docs/crm/FIRST_CONTACT_PLAN.md).",
  },
  "voiceBots.dispatchCalls": {
    name: "voiceBots.dispatchCalls",
    queueClass: "realtime",
    isRecurring: true,
    repeatMs: 15 * 1000,
    isTenantScoped: false,
    description: "Places due voice bot calls, at most two at a time per workspace, highest priority first, inside each bot's calling hours; closes calls Plivo never reported on (voice bot plan wave E).",
  },
  "voiceBots.refreshKnowledge": {
    name: "voiceBots.refreshKnowledge",
    queueClass: "operational",
    isRecurring: true,
    repeatMs: 60 * 60 * 1000,
    isTenantScoped: false,
    description: "Reads again the voice bots' web pages and catalogue programs once a day (unchanged text keeps its passages), and retries sources stuck processing (voice bot plan wave D).",
  },
  "transfers.recoverStale": {
    name: "transfers.recoverStale",
    queueClass: "operational",
    isRecurring: true,
    repeatMs: 5 * 60 * 1000,
    isTenantScoped: false,
    description: "Queues again imports and exports whose worker stopped part-way (their lease ran out), or marks them failed after three attempts and tells the requester (round-2 plan B4).",
  },
  "archive.purge": {
    name: "archive.purge",
    queueClass: "operational",
    isRecurring: true,
    isTenantScoped: false,
    description: "Permanently deletes automations, forms, Smart Views, reports, rules and templates archived more than 30 days ago, across all tenants (rules that payouts or points refer to stay archived).",
  },
  "communications.processSuppressionExpiry": {
    name: "communications.processSuppressionExpiry",
    queueClass: "operational",
    isRecurring: true,
    isTenantScoped: false,
    description: "Expires due communication suppressions across all tenants (legacy rows deleted; tenant suppression rows revoked, never deleted) and finishes the 0181 migration's non-ASCII legacy addresses.",
  },
  // Communications P1 WP-5: matches attempts without a result against provider evidence; flags manual decisions.
  // Communications P2 WP-L: low-credit alerts and message-history retention.
  "communications.lowCreditAlerts": {
    name: "communications.lowCreditAlerts", queueClass: "operational", isRecurring: true,
    repeatMs: 15 * 60 * 1000, isTenantScoped: false,
    description: "Alerts workspace admins once per low-credit episode when the communications credit balance falls below the threshold (Communications P2 WP-L).",
  },
  "communications.messageHistoryRetention": {
    name: "communications.messageHistoryRetention", queueClass: "operational", isRecurring: true,
    repeatMs: 60 * 60 * 1000, isTenantScoped: false,
    description: "Deletes tenant message history rows past the 2-year retention, in bounded batches (Communications P2 WP-L).",
  },
  // Communications P2 WP-N: expired 14-day legacy rollback windows become BLOCKED.
  "communications.emailRoutingRollbackExpiry": {
    name: "communications.emailRoutingRollbackExpiry", queueClass: "operational", isRecurring: true,
    repeatMs: 24 * 60 * 60 * 1000, isTenantScoped: false,
    description: "Moves workspaces whose 14-day legacy email rollback window has passed to BLOCKED and notifies tenant and platform admins (Communications P2 WP-N).",
  },
  // Communications P3 WP-3F: campaign execution (start, chunked dispatch through the P2 send intent, control, completion).
  "communications.executeCampaignRuns": {
    name: "communications.executeCampaignRuns", queueClass: "operational", isRecurring: true,
    repeatMs: 30_000, isTenantScoped: false,
    description: "Starts due email-campaign runs after re-checking approval, gates, reputation and price; dispatches expanded runs in chunks of at most 100 through the P2 send intent (budget, recipient cap, per-tenant backpressure, warm-up and account headroom; round-robin across tenants); releases queued messages of paused/cancelled runs; completes runs and alerts on stalled runs (Communications P3 WP-3F).",
  },
  // Communications P3 WP-3L: campaign analytics rollups, reconciliation and tracking-event retention.
  "communications.analyticsRollups": {
    name: "communications.analyticsRollups", queueClass: "operational", isRecurring: true,
    repeatMs: 60_000, isTenantScoped: false,
    description: "Recomputes changed hourly/daily email campaign analytics buckets (idempotent full-bucket recompute) and snapshots message dimensions (Communications P3 WP-3L).",
  },
  "communications.analyticsReconcile": {
    name: "communications.analyticsReconcile", queueClass: "operational", isRecurring: true,
    repeatMs: 24 * 60 * 60 * 1000, isTenantScoped: false,
    description: "Reconciles the last 3 days of email analytics rollups against the outbox, events and credit ledger, recording and repairing mismatches (Communications P3 WP-3L).",
  },
  "communications.analyticsRetention": {
    name: "communications.analyticsRetention", queueClass: "operational", isRecurring: true,
    repeatMs: 60 * 60 * 1000, isTenantScoped: false,
    description: "Deletes raw email tracking events after 90 days and aggregates after 2 years, in bounded batches (Communications P3 WP-3L).",
  },
  // Communications P3 WP-3N: durable engagement triggers, confirmed-failure fallbacks, engagement history purge.
  "automation.processEngagement": {
    name: "automation.processEngagement", queueClass: "operational", isRecurring: true,
    repeatMs: 15_000, isTenantScoped: false,
    description: "Feeds email engagement events (delivered/opened/clicked/bounced/complained/unsubscribed) to automation triggers and wait-for-engagement steps, exactly once per event per automation (Communications P3 WP-3N).",
  },
  "automation.processEngagementFallbacks": {
    name: "automation.processEngagementFallbacks", queueClass: "operational", isRecurring: true,
    repeatMs: 60_000, isTenantScoped: false,
    description: "Fires journey email fallbacks only after a confirmed failure, never after a possible acceptance (Communications P3 WP-3N).",
  },
  "automation.purgeEngagementHistory": {
    name: "automation.purgeEngagementHistory", queueClass: "operational", isRecurring: true,
    repeatMs: 24 * 60 * 60 * 1000, isTenantScoped: false,
    description: "Purges old automation engagement delivery history in bounded batches (Communications P3 WP-3N).",
  },
  // Communications P3 WP-3K: rolling bounce/complaint rates, warn/restrict/pause (observe-only by default), warm-up.
  "communications.evaluateReputation": {
    name: "communications.evaluateReputation", queueClass: "operational", isRecurring: true,
    repeatMs: 300_000, isTenantScoped: false,
    description: "Evaluates per-tenant and per-domain sending reputation from projected events (warn/restrict/pause; observe-only unless COMM_REPUTATION_ENFORCE) and advances warm-up caps (Communications P3 WP-3K).",
  },
  // Communications P3 WP-3D: snapshot audiences (SNAPSHOT policy) in bounded chunks; never sends.
  "communications.buildAudienceSnapshots": {
    name: "communications.buildAudienceSnapshots", queueClass: "operational", isRecurring: true, isTenantScoped: false,
    description: "Builds due campaign audience snapshots across all tenants in bounded keyset chunks under a lease (P3 WP-3D); never sends.",
  },
  // Communications P3 WP-3D: expands due campaign runs into per-address recipient rows; never sends.
  "communications.expandCampaignAudiences": {
    name: "communications.expandCampaignAudiences", queueClass: "operational", isRecurring: true, isTenantScoped: false,
    description: "Expands due campaign runs (campaign RUNNING) into per-address recipient rows with eligibility and reasons, holding runs above their approved cap (P3 WP-3D); never sends.",
  },
  // Communications P3 WP-3E: one run per due scheduled campaign occurrence; never sends.
  "communications.materializeCampaignOccurrences": {
    name: "communications.materializeCampaignOccurrences", queueClass: "operational", isRecurring: true,
    repeatMs: 60_000, isTenantScoped: false,
    description: "Creates one run per due scheduled email-campaign occurrence (unique occurrence key); skips occurrences more than 30 minutes late unless late send is on (at most 24 h) and notifies the author; never sends (Communications P3 WP-3E).",
  },
  "communications.reconcileAttempts": {
    name: "communications.reconcileAttempts", queueClass: "operational", isRecurring: true,
    repeatMs: 60_000, isTenantScoped: false,
    description: "Reconciles communications-service attempt results that were recorded but never reported, and flags aged UNKNOWN_ACCEPTANCE messages, at most 200 per run (Communications P1 WP-5).",
  },
  // Communications P1 WP-3: the signed internal API's replay nonces expire after their window (review I-4: every minute, looped).
  "communications.purgeServiceNonces": {
    name: "communications.purgeServiceNonces", queueClass: "operational", isRecurring: true,
    repeatMs: 60_000, isTenantScoped: false,
    description: "Deletes expired communications-service request nonces (CommServiceNonce) in 5 000-row batches until none are left, at most 100 000 per run (Communications P1 WP-3, review I-4).",
  },
  // Communications P2 WP-I: ticks hourly, works once per platform day (run row per day): prepaid
  // expiry entries, ledger vs captures vs accepted attempts mismatches, metered platform mail rollup.
  "communications.reconcileCredits": {
    name: "communications.reconcileCredits", queueClass: "operational", isRecurring: true,
    repeatMs: 60 * 60 * 1000, isTenantScoped: false,
    description: "Daily communications credit reconciliation: expires unused prepaid credits, flags journal/bucket/reservation/accepted-attempt mismatches and refreshes metered platform mail counts (Communications P2 WP-I).",
  },
  // Communications P2 WP-K (added by WP-I on the coordinator's instruction, so one agent edits this file).
  "communications.snapshotRetention": {
    name: "communications.snapshotRetention", queueClass: "operational", isRecurring: true,
    repeatMs: 60 * 60 * 1000, isTenantScoped: false,
    description: "Deletes expired sent-content snapshot objects from private storage and marks their rows DELETED (Communications P2 WP-K).",
  },
  "modules.processTrials": {
    name: "modules.processTrials",
    queueClass: "operational",
    isRecurring: true,
    isTenantScoped: false,
    description: "Sends 7-day module-trial warnings and suspends modules whose trial ended (with dependents), pausing their live work.",
  },
  "modules.processHealth": {
    name: "modules.processHealth",
    queueClass: "operational",
    isRecurring: true,
    isTenantScoped: false,
    description: "Refreshes module health snapshots (setup, failing connectors, backed-up work, stale data) for active tenants checked longest ago, and sends the once-a-day admin notice for failing connectors or backed-up work.",
  },
  "cases.processSlaEscalations": {
    name: "cases.processSlaEscalations",
    queueClass: "operational",
    isRecurring: true,
    isTenantScoped: false,
    description: "Escalates case SLA breaches across all tenants.",
  },
  "cases.dispatchSurveys": {
    name: "cases.dispatchSurveys",
    queueClass: "operational",
    isRecurring: true,
    isTenantScoped: false,
    description: "Dispatches due case surveys across all tenants.",
  },
  "cases.refreshAnalyticsSnapshots": {
    name: "cases.refreshAnalyticsSnapshots",
    queueClass: "operational",
    isRecurring: true,
    isTenantScoped: false,
    description: "Refreshes case analytics snapshots across all tenants.",
  },
  "applications.documentReminders": {
    name: "applications.documentReminders", queueClass: "operational", isRecurring: true, isTenantScoped: false,
    description: "Delivers opted-in owner document reminders for applications.",
  },
  "cases.alertStaleUnassigned": {
    name: "cases.alertStaleUnassigned",
    queueClass: "operational",
    isRecurring: true,
    isTenantScoped: false,
    repeatMs: 60 * 60_000,
    description: "Tells each queue member once a day about cases that have had no owner for over 24 hours, in all tenants.",
  },
  "metrics.computeGrainSnapshots": {
    name: "metrics.computeGrainSnapshots",
    queueClass: "operational",
    isRecurring: true,
    isTenantScoped: false,
    description: "Computes due metric-grain snapshots across all tenants.",
  },
});

// --- heavy: the audit's own named example workload -- export/import/report generation. Includes
// both recurring "scan and process a bounded batch" ticks (reports.*, exports.processExpiry, all
// isTenantScoped: false -- see the field doc above) AND the two dynamically-enqueued,
// genuinely-single-tenant-per-job types (exports.process, imports.process) that job-fairness.ts's
// per-tenant concurrency cap actually applies to. ---
const heavyEntries = makeRegistry({
  "reports.processRollups": {
    name: "reports.processRollups",
    queueClass: "heavy",
    isRecurring: true,
    isTenantScoped: false,
    description: "Processes pending report-refresh jobs (processPendingReportRefreshJobs) across all tenants.",
  },
  "reports.processRollupSchedule": {
    name: "reports.processRollupSchedule",
    queueClass: "heavy",
    isRecurring: true,
    isTenantScoped: false,
    description: "Enqueues due report-rollup refreshes across all tenants.",
  },
  "reports.processSchedules": {
    name: "reports.processSchedules",
    queueClass: "heavy",
    isRecurring: true,
    isTenantScoped: false,
    description: "Runs due scheduled reports across all tenants.",
  },
  "reports.retryFailedSchedules": {
    name: "reports.retryFailedSchedules",
    queueClass: "heavy",
    isRecurring: true,
    isTenantScoped: false,
    description: "Retries failed report schedules across all tenants.",
  },
  "exports.processExpiry": {
    name: "exports.processExpiry",
    queueClass: "heavy",
    isRecurring: true,
    isTenantScoped: false,
    description: "Expires stale export files across all tenants.",
  },
  "exports.process": {
    name: "exports.process",
    queueClass: "heavy",
    isRecurring: false,
    isTenantScoped: true,
    description: "Generates one export request's file. Dynamically enqueued per export request; subject to the per-tenant fairness cap (job-fairness.ts).",
  },
  "imports.process": {
    name: "imports.process",
    queueClass: "heavy",
    isRecurring: false,
    isTenantScoped: true,
    description: "Processes one import job's rows. Dynamically enqueued per import job; subject to the per-tenant fairness cap (job-fairness.ts).",
  },
});

// --- ml: model training/scoring work -- CPU/memory-heavy per job, so this class defaults to a
// LOW concurrency (see DEFAULT_CONCURRENCY_BY_CLASS below) regardless of how many jobs are
// queued. ---
const mlEntries = makeRegistry({
  "scoring.processScheduledRetraining": {
    name: "scoring.processScheduledRetraining",
    queueClass: "ml",
    isRecurring: true,
    isTenantScoped: false,
    description: "Runs due scheduled scoring-model retraining across all tenants.",
  },
  "scoring.recomputeRules": {
    name: "scoring.recomputeRules",
    queueClass: "ml",
    isRecurring: false,
    isTenantScoped: true,
    description: "Recomputes rule-based lead scores for one tenant. Dynamically enqueued (deduped per tenant).",
  },
  "scoring.recomputeSelfLearning": {
    name: "scoring.recomputeSelfLearning",
    queueClass: "ml",
    isRecurring: false,
    isTenantScoped: true,
    description: "Recomputes predictive (self-learning) scores for one tenant. Dynamically enqueued (deduped per tenant).",
  },
});

export const JOB_REGISTRY = {
  ...realtimeEntries,
  ...operationalEntries,
  ...heavyEntries,
  ...mlEntries,
};

export type CrmJobName = keyof typeof JOB_REGISTRY;

export function isCrmJobName(name: string): name is CrmJobName {
  return Object.prototype.hasOwnProperty.call(JOB_REGISTRY, name);
}

export function jobRegistryEntry(name: CrmJobName): JobRegistryEntry {
  return JOB_REGISTRY[name];
}

export function allJobNames(): CrmJobName[] {
  return Object.keys(JOB_REGISTRY) as CrmJobName[];
}

export function jobNamesForClass(queueClass: JobQueueClass): CrmJobName[] {
  return allJobNames().filter((name) => JOB_REGISTRY[name].queueClass === queueClass);
}

export function recurringJobNamesForClass(queueClass: JobQueueClass): CrmJobName[] {
  return jobNamesForClass(queueClass).filter((name) => JOB_REGISTRY[name].isRecurring);
}

// One BullMQ queue name per workload class -- "crm-jobs" (background) and "crm-jobs-realtime"
// (from the first WP10 pass) become four: realtime is unchanged, and what used to be one
// "crm-jobs" background queue splits into "crm-jobs-operational", "crm-jobs-heavy", and
// "crm-jobs-ml". The realtime queue name is intentionally left as-is (not renamed to
// "crm-jobs-realtime-v2" or similar) since renaming it would needlessly orphan whatever's already
// queued there across a deploy.
export const QUEUE_NAME_BY_CLASS: Record<JobQueueClass, string> = {
  realtime: "crm-jobs-realtime",
  operational: "crm-jobs-operational",
  heavy: "crm-jobs-heavy",
  ml: "crm-jobs-ml",
};

export function queueNameForClass(queueClass: JobQueueClass): string {
  return QUEUE_NAME_BY_CLASS[queueClass];
}

export function queueNameForJob(name: CrmJobName): string {
  return QUEUE_NAME_BY_CLASS[JOB_REGISTRY[name].queueClass];
}

// One concurrency env var per class, following the existing WORKER_CONCURRENCY_REALTIME /
// WORKER_CONCURRENCY_BACKGROUND naming convention from the first WP10 pass.
export const CONCURRENCY_ENV_VAR_BY_CLASS: Record<JobQueueClass, string> = {
  realtime: "WORKER_CONCURRENCY_REALTIME",
  operational: "WORKER_CONCURRENCY_OPERATIONAL",
  heavy: "WORKER_CONCURRENCY_HEAVY",
  ml: "WORKER_CONCURRENCY_ML",
};

// ML jobs (model training/scoring) are CPU/memory-heavy per job, so this class defaults to a low
// concurrency regardless of queue depth -- running many at once risks starving the whole worker
// process's memory/CPU budget, not just other ML jobs. Heavy (export/import/report) defaults
// modestly higher since a single job is typically I/O-bound (DB reads, file writes), not
// CPU-pegged, but still lower than realtime/operational's "many small, fast jobs" profile.
export const DEFAULT_CONCURRENCY_BY_CLASS: Record<JobQueueClass, number> = {
  realtime: 5,
  operational: 5,
  heavy: 3,
  ml: 2,
};

// Default per-tenant concurrent-heavy-job cap for job-fairness.ts (see that file for the full
// mechanism). Configurable via JOB_FAIRNESS_HEAVY_MAX_CONCURRENT_PER_TENANT.
export const DEFAULT_TENANT_FAIRNESS_MAX_CONCURRENT = 2;

/**
 * Resolves a workload class's Worker concurrency from its own env var, falling back (for
 * "operational" only) to the pre-existing WORKER_CONCURRENCY_BACKGROUND / WORKER_CONCURRENCY env
 * vars so an unmodified deployment's config keeps meaning the same thing it did before this
 * change -- "operational" is the direct successor of the old single "background" class (it keeps
 * the largest share of the old background job list). "heavy" and "ml" are newly split OUT of that
 * same old background budget, so they deliberately do NOT also inherit
 * WORKER_CONCURRENCY_BACKGROUND -- letting all three classes separately claim that same old number
 * would silently triple total worker concurrency on a deployment that hasn't set the new
 * per-class env vars yet. Operators should set WORKER_CONCURRENCY_HEAVY/WORKER_CONCURRENCY_ML
 * explicitly once they've re-tuned for the four-class split; until then they get these
 * deliberately modest defaults instead of an inherited, untuned number.
 */
export function resolveConcurrency(queueClass: JobQueueClass): number {
  const envVar = CONCURRENCY_ENV_VAR_BY_CLASS[queueClass];
  const raw = process.env[envVar];
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  if (queueClass === "operational") {
    const legacy = Number(process.env.WORKER_CONCURRENCY_BACKGROUND || process.env.WORKER_CONCURRENCY || DEFAULT_CONCURRENCY_BY_CLASS.operational);
    if (Number.isFinite(legacy) && legacy > 0) return legacy;
  }
  return DEFAULT_CONCURRENCY_BY_CLASS[queueClass];
}
