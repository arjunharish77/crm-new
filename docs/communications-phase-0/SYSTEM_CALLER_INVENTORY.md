# P0 source caller inventory

**12 December 2026 — refreshed from the latest working files after B14/A04/P0-26.** Read [the interpretation, priority gaps and permission matrix](SYSTEM_CALLER_PERMISSION_MATRIX.md). This is a static inventory, not a list of authorized bypasses or a runtime certificate.

The read-only [scanner](../../scripts/communications-p0-system-inventory.mjs) scanned **1628 files**, finding **374 source sites in 62 files** plus **106 script sites**. No SQL/environment/production/provider operation. Conditional alternatives count separately; anonymous callback locations are lexical, not runtime edges.

## Source file classification

| File | Explicit sites | Classification / authority still to verify |
|---|---:|---|
| [app/api/platform-admin/rate-limits/stats/route.ts](../../src/app/api/platform-admin/rate-limits/stats/route.ts) | 1 | PLATFORM: guarded cross-tenant operation; complete caller/effect certification pending |
| [app/api/platform-admin/tenants/[id]/module-health/route.ts](../../src/app/api/platform-admin/tenants/[id]/module-health/route.ts) | 1 | REVIEW: caller authority/effects require classification |
| [lib/db/pool.ts](../../src/lib/db/pool.ts) | 1 | CORE: query/transaction/pool mechanism; not caller authorization |
| [lib/db/query.ts](../../src/lib/db/query.ts) | 5 | CORE: query/transaction/pool mechanism; not caller authorization |
| [lib/db/transaction.ts](../../src/lib/db/transaction.ts) | 1 | CORE: query/transaction/pool mechanism; not caller authorization |
| [lib/repositories/api-keys-postgres.ts](../../src/lib/repositories/api-keys-postgres.ts) | 1 | AUTH/DELEGATED: B12 exact credential, scoped policy/metadata and callback lifetime tested; key administration/full mutations/ingress remain open |
| [lib/repositories/auth-admin-postgres.ts](../../src/lib/repositories/auth-admin-postgres.ts) | 26 | AUTH/PLATFORM: B09-B provisioning and B09-C fixed bootstrap tested; broader transition remains open |
| [lib/repositories/automations-postgres.ts](../../src/lib/repositories/automations-postgres.ts) | 17 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/repositories/case-survey-postgres.ts](../../src/lib/repositories/case-survey-postgres.ts) | 1 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/repositories/cases-postgres.ts](../../src/lib/repositories/cases-postgres.ts) | 3 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/repositories/forms-postgres.ts](../../src/lib/repositories/forms-postgres.ts) | 1 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/repositories/marketplace-postgres.ts](../../src/lib/repositories/marketplace-postgres.ts) | 25 | PLATFORM: guarded cross-tenant operation; complete caller/effect certification pending |
| [lib/repositories/report-rollups-postgres.ts](../../src/lib/repositories/report-rollups-postgres.ts) | 2 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/repositories/report-schedules-postgres.ts](../../src/lib/repositories/report-schedules-postgres.ts) | 4 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/repositories/retention-postgres.ts](../../src/lib/repositories/retention-postgres.ts) | 10 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/repositories/tasks-postgres.ts](../../src/lib/repositories/tasks-postgres.ts) | 5 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/server/admin-modules.ts](../../src/lib/server/admin-modules.ts) | 2 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/server/admin.ts](../../src/lib/server/admin.ts) | 11 | PLATFORM: guarded cross-tenant operation; complete caller/effect certification pending |
| [lib/server/archive-items.ts](../../src/lib/server/archive-items.ts) | 1 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/server/audit-write.ts](../../src/lib/server/audit-write.ts) | 1 | CHECKED: narrow CRM boundary locally tested; broader callers remain open |
| [lib/server/call-recordings.ts](../../src/lib/server/call-recordings.ts) | 2 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/server/communications.ts](../../src/lib/server/communications.ts) | 7 | JOB/MIXED: B10 exact worker/report scope and local atomicity tested; provider callbacks/suppression and wider effects remain review |
| [lib/server/crm.ts](../../src/lib/server/crm.ts) | 3 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/server/exports.ts](../../src/lib/server/exports.ts) | 9 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/server/housekeeping.ts](../../src/lib/server/housekeeping.ts) | 2 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/server/inbuilt-reports.ts](../../src/lib/server/inbuilt-reports.ts) | 4 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/server/inbound-webhooks.ts](../../src/lib/server/inbound-webhooks.ts) | 1 | AUTH/CREDENTIAL: B11 exact existing HMAC proof and temporary scope tested; full capture/ingress remain open |
| [lib/server/marketing-communications.ts](../../src/lib/server/marketing-communications.ts) | 1 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/server/marketing-journeys.ts](../../src/lib/server/marketing-journeys.ts) | 2 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/server/marketplace-events.ts](../../src/lib/server/marketplace-events.ts) | 4 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/server/marketplace-inbound.ts](../../src/lib/server/marketplace-inbound.ts) | 2 | AUTH/MIXED: saved identity/credential discovery; B08 mutations locally tested, wider auth/ingress/issuance remain open |
| [lib/server/marketplace-sync.ts](../../src/lib/server/marketplace-sync.ts) | 1 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/server/metrics.ts](../../src/lib/server/metrics.ts) | 1 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/server/mfa.ts](../../src/lib/server/mfa.ts) | 6 | AUTH/MIXED: saved identity/credential discovery; B08 mutations locally tested, wider auth/ingress/issuance remain open |
| [lib/server/module-access.ts](../../src/lib/server/module-access.ts) | 1 | PLATFORM: B09-A checked target discovery and atomic resolution; list/request/bundle paths remain wider review |
| [lib/server/module-emergency.ts](../../src/lib/server/module-emergency.ts) | 14 | PLATFORM: B09-D saved operator/target/lifetime/CLI tested; wider credential/release gates remain |
| [lib/server/module-entitlements.ts](../../src/lib/server/module-entitlements.ts) | 1 | PLATFORM/JOB: B05 discovery tested; B09-A checked module transactions tested; B09-D emergency now tested; broader caller certification remains |
| [lib/server/module-health.ts](../../src/lib/server/module-health.ts) | 4 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/server/next-best-action.ts](../../src/lib/server/next-best-action.ts) | 2 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/server/notification-reader.ts](../../src/lib/server/notification-reader.ts) | 2 | CHECKED: narrow CRM boundary locally tested; broader callers remain open |
| [lib/server/notifications.ts](../../src/lib/server/notifications.ts) | 1 | CHECKED: narrow CRM boundary locally tested; broader callers remain open |
| [lib/server/password-policy.ts](../../src/lib/server/password-policy.ts) | 9 | AUTH/MIXED: saved identity/credential discovery; B08 mutations locally tested, wider auth/ingress/issuance remain open |
| [lib/server/platform-actor.ts](../../src/lib/server/platform-actor.ts) | 1 | CHECKED PLATFORM: saved active account/membership recheck; internal authority boundary, not authentication or service grant |
| [lib/server/platform-alert-outbox.ts](../../src/lib/server/platform-alert-outbox.ts) | 2 | CHECKED: narrow CRM boundary locally tested; broader callers remain open |
| [lib/server/plivo.ts](../../src/lib/server/plivo.ts) | 2 | CALL/VOICE: existing signed callback/worker paths; classify only, no feature change |
| [lib/server/privileged-actions.ts](../../src/lib/server/privileged-actions.ts) | 9 | PLATFORM: guarded cross-tenant operation; complete caller/effect certification pending |
| [lib/server/realtime-notifications.ts](../../src/lib/server/realtime-notifications.ts) | 1 | CHECKED: narrow CRM boundary locally tested; broader callers remain open |
| [lib/server/secret-backfill.ts](../../src/lib/server/secret-backfill.ts) | 14 | MAINTENANCE: owner-side secret encryption task, never a service grant |
| [lib/server/security-policy.ts](../../src/lib/server/security-policy.ts) | 4 | AUTH/PLATFORM: B01 saved-subject readers and B09-B checked global provisioning policy; wider auth/ingress remain open |
| [lib/server/self-learning-scoring.ts](../../src/lib/server/self-learning-scoring.ts) | 1 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/server/sessions.ts](../../src/lib/server/sessions.ts) | 9 | AUTH/MIXED: saved identity/credential discovery; B08 mutations locally tested, wider auth/ingress/issuance remain open |
| [lib/server/system-health.ts](../../src/lib/server/system-health.ts) | 2 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/server/telephony-call-updates.ts](../../src/lib/server/telephony-call-updates.ts) | 1 | CALL/VOICE: existing signed callback/worker paths; classify only, no feature change |
| [lib/server/tenant-suspension.ts](../../src/lib/server/tenant-suspension.ts) | 9 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/server/transfer-recovery.ts](../../src/lib/server/transfer-recovery.ts) | 2 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/server/user-management-context.ts](../../src/lib/server/user-management-context.ts) | 1 | CHECKED: narrow CRM boundary locally tested; broader callers remain open |
| [lib/server/voice-bot-calls.ts](../../src/lib/server/voice-bot-calls.ts) | 85 | CALL/VOICE: existing signed callback/worker paths; classify only, no feature change |
| [lib/server/voice-bot-knowledge.ts](../../src/lib/server/voice-bot-knowledge.ts) | 14 | CALL/VOICE: existing signed callback/worker paths; classify only, no feature change |
| [lib/server/voice-bot-sessions.ts](../../src/lib/server/voice-bot-sessions.ts) | 5 | CALL/VOICE: existing signed callback/worker paths; classify only, no feature change |
| [lib/server/voice-providers.ts](../../src/lib/server/voice-providers.ts) | 9 | CALL/VOICE: existing signed callback/worker paths; classify only, no feature change |
| [lib/server/webhook-outbox.ts](../../src/lib/server/webhook-outbox.ts) | 2 | JOB/MIXED: discovery/inner effects and tenant callers require handler-specific certification |
| [lib/server/workspace-networks.ts](../../src/lib/server/workspace-networks.ts) | 3 | AUTH/MIXED: saved identity/credential discovery; B08 mutations locally tested, wider auth/ingress/issuance remain open |

## Every matched source site by enclosing function

Locations are current scanner output; callback labels are lexical and are not a runtime authorization proof.

### src/app/api/platform-admin/rate-limits/stats/route.ts

- `GET`: `queryAsSystem` at 20.

### src/app/api/platform-admin/tenants/[id]/module-health/route.ts

- `GET`: `queryOneAsSystem` at 13.

### src/lib/db/pool.ts

- `withClient`: `getPool` at 89.

### src/lib/db/query.ts

- `query`: `getPool` at 88.
- `execute`: `getPool` at 113.
- `queryAsSystem`: `getPool` at 158.
- `queryOneAsSystem`: `queryAsSystem` at 171.
- `executeAsSystem`: `getPool` at 178.

### src/lib/db/transaction.ts

- `runTransaction`: `getPool` at 32.

### src/lib/repositories/api-keys-postgres.ts

- `authenticateApiKeyRequest`: `queryOneAsSystem` at 290. Last-used metadata now ordinary exact-tenant SQL inside verified scope.

### src/lib/repositories/auth-admin-postgres.ts

- `getLoginUserByEmail`: `queryOneAsSystem` at 140.
- `getLoginUserById`: `queryOneAsSystem` at 167.
- `isTenantSuspended`: `queryOneAsSystem` at 192.
- `getActivePlatformAdminByUserId`: `queryOneAsSystem` at 200.
- `getBootstrapStatus`: `queryOneAsSystem` at 209.
- `bootstrapPlatformAdmin`: `withClient` at 226.
- `getCurrentUserById`: `queryOneAsSystem` at 287, 295, 299, 312, 315; `queryAsSystem` at 305, 323, 338, 349.
- `listTenants`: `queryAsSystem` at 664, 666, 667.
- `changeTenantStatus`: `executeAsSystem` at 808.
- `getTenantConfigForPlatformAdmin`: `queryOneAsSystem` at 850, 851.
- `changeTenantEnvironment`: `queryOneAsSystem` at 867.
- `upsertTenantMaintenanceBanner`: `queryOneAsSystem` at 878, 880, 885.
- `impersonateTenantUser`: `queryOneAsSystem` at 904.

### src/lib/repositories/automations-postgres.ts

- `purgeArchivedAutomations`: `queryAsSystem` at 1923.
- `runAutomationInSegments`: `queryOneAsSystem` at 2071.
- `processAutomationEventBacklog`: `queryAsSystem` at 2305.
- `claimBacklogEvent`: `queryOneAsSystem` at 2348.
- `finish`: `executeAsSystem` at 2365.
- `runBacklogEvent`: `executeAsSystem` at 2372; `queryOneAsSystem` at 2384, 2387; `queryAsSystem` at 2407.
- `processDueAutomationJobsInternal`: `executeAsSystem` at 2539, 2589, 2606; `queryAsSystem` at 2550; `queryOneAsSystem` at 2562.
- `recordQueueFailure`: `executeAsSystem` at 2579.
- `afterCall`: `executeAsSystem` at 2634.
- `afterStop`: `executeAsSystem` at 2640.

### src/lib/repositories/case-survey-postgres.ts

- `dispatchCaseSurveys`: `queryAsSystem` at 93.

### src/lib/repositories/cases-postgres.ts

- `processCaseSlaEscalations`: `queryAsSystem` at 854, 872.
- `alertStaleUnassignedCases`: `queryAsSystem` at 976.

### src/lib/repositories/forms-postgres.ts

- `purgeArchivedForms`: `queryAsSystem` at 576.

### src/lib/repositories/marketplace-postgres.ts

- `approvePlatformWritePermissions`: `queryOneAsSystem` at 800; `executeAsSystem` at 808, 814.
- `rejectPlatformWritePermissions`: `queryOneAsSystem` at 822.
- `listPendingPlatformPermissionChangesForPlatformAdmin`: `queryAsSystem` at 834.
- `listMarketplaceAppsForPlatformAdmin`: `queryAsSystem` at 1071.
- `suspendAppAsPlatformAdmin`: `queryOneAsSystem` at 1091; `executeAsSystem` at 1096.
- `rotateAppSecretAsPlatformAdmin`: `queryOneAsSystem` at 1115, 1117, 1122.
- `listPendingVersionsForPlatformAdmin`: `queryAsSystem` at 1138.
- `approveAppVersion`: `queryOneAsSystem` at 1156, 1164, 1167.
- `rejectAppVersion`: `queryOneAsSystem` at 1180, 1188, 1191.
- `unpublishApp`: `queryOneAsSystem` at 1205.
- `setAppTrustLevel`: `queryOneAsSystem` at 1226.
- `blockAppForTenant`: `queryOneAsSystem` at 1239; `executeAsSystem` at 1242.
- `unblockAppForTenant`: `executeAsSystem` at 1255; `queryOneAsSystem` at 1257.
- `listAppTenantBlocksForPlatformAdmin`: `queryAsSystem` at 1265.

### src/lib/repositories/report-rollups-postgres.ts

- `processDueReportRollupRefreshes`: `queryAsSystem` at 157.
- `processPendingReportRefreshJobs`: `queryAsSystem` at 217.

### src/lib/repositories/report-schedules-postgres.ts

- `processDueReportSchedules`: `queryAsSystem` at 168; `queryOneAsSystem` at 183.
- `retryFailedReportSchedules`: `queryAsSystem` at 228; `queryOneAsSystem` at 240.

### src/lib/repositories/retention-postgres.ts

- `getOrCreateDataRetentionPolicyForTenantId`: `queryOneAsSystem` at 19, 22.
- `updateDataRetentionPolicyForTenantId`: `queryOneAsSystem` at 58.
- `listDataRetentionPoliciesForPlatformAdmin`: `queryAsSystem` at 67.
- `policyFor`: `queryOneAsSystem` at 139.
- `previewDataRetentionForTenant`: `queryOneAsSystem` at 148.
- `enforceDataRetentionForTenant`: `executeAsSystem` at 182, 184.
- `processDueDataRetentionEnforcement`: `queryAsSystem` at 195.
- `previewAllDataRetention`: `queryAsSystem` at 216.

### src/lib/repositories/tasks-postgres.ts

- `processDueTaskReminders`: `queryAsSystem` at 949.
- `processTaskReminderEscalations`: `queryAsSystem` at 989.
- `processOverdueTaskAutomations`: `queryAsSystem` at 1021.
- `processTaskSlaBreaches`: `queryAsSystem` at 1051, 1066.

### src/lib/server/admin-modules.ts

- `recomputeLeadScoresForTenant`: `queryAsSystem` at 581; `executeAsSystem` at 600.

### src/lib/server/admin.ts

- `getPlatformUsageOverview`: `queryAsSystem` at 182, 184; `queryOneAsSystem` at 183, 187, 188, 189.
- `getPlatformAutomationStats`: `queryOneAsSystem` at 220, 222; `queryAsSystem` at 221, 223.
- `setTenantStatusForPlatformAdmin`: `queryOneAsSystem` at 274.

### src/lib/server/archive-items.ts

- `purgeArchivedItems`: `queryAsSystem` at 145.

### src/lib/server/audit-write.ts

- `writeAuditRow`: `queryOneAsSystem` at 31.

### src/lib/server/call-recordings.ts

- `expireCallRecordings`: `queryAsSystem` at 133; `executeAsSystem` at 141.

### src/lib/server/communications.ts

- `processDueSuppressionExpiry`: `executeAsSystem` at 442.
- `processCommunicationOutbox`: `queryAsSystem` at 1334.
- `queuePendingReportEmailDeliveries`: `queryAsSystem` at 1569.
- `suppressForProviderEvent`: `executeAsSystem` at 1662.
- `recordProviderWebhookForConfig`: `queryOneAsSystem` at 1676.
- `<callback>`: `queryOneAsSystem` at 1692, 1699.

### src/lib/server/crm.ts

- `processImportJob`: `queryOneAsSystem` at 1930.
- `checkpoint`: `queryOneAsSystem` at 1969.
- `failStaleImportJob`: `queryOneAsSystem` at 2034.

### src/lib/server/exports.ts

- `processExpiredExportFiles`: `queryAsSystem` at 1117; `executeAsSystem` at 1128.
- `processExportRequest`: `queryOneAsSystem` at 1142, 1165, 1174, 1182.
- `<callback>`: `executeAsSystem` at 1186.
- `rejectUnstartedExport`: `executeAsSystem` at 1269.
- `failStaleExportRequest`: `queryOneAsSystem` at 1285.

### src/lib/server/housekeeping.ts

- `runHousekeeping`: `executeAsSystem` at 38, 40.

### src/lib/server/inbound-webhooks.ts

- `getInboundWebhookCredential`: `queryOneAsSystem` at 33.

### src/lib/server/inbuilt-reports.ts

- `runScheduledDataQualityScan`: `queryAsSystem` at 1963; `executeAsSystem` at 1989.
- `refreshCaseAnalyticsSnapshots`: `queryAsSystem` at 4438; `executeAsSystem` at 4459.

### src/lib/server/marketing-communications.ts

- `processDueCampaignLaunches`: `queryAsSystem` at 659.

### src/lib/server/marketing-journeys.ts

- `alertDegradedJourneys`: `queryAsSystem` at 1111.
- `processDueJourneyEnrollmentRefresh`: `queryAsSystem` at 1134.

### src/lib/server/marketplace-events.ts

- `processAppEventDeliveries`: `queryAsSystem` at 209; `queryOneAsSystem` at 215.
- `getSuspectedProviderOutages`: `queryAsSystem` at 260.
- `getCrossTenantAppHealthOverview`: `queryAsSystem` at 334.

### src/lib/server/marketplace-inbound.ts

- `authenticateMarketplaceAppRequest`: `queryOneAsSystem` at 91; `queryAsSystem` at 102.

### src/lib/server/marketplace-sync.ts

- `processDueAppSyncs`: `queryAsSystem` at 245.

### src/lib/server/metrics.ts

- `computeDueMetricGrainSnapshots`: `queryAsSystem` at 389.

### src/lib/server/mfa.ts

- `claimTotpCode`: `executeAsSystem` at 30.
- `resolveMfaRequirement`: `queryOneAsSystem` at 76.
- `verifyMfaLoginCode`: `queryOneAsSystem` at 192.
- `createTrustedDevice`: `executeAsSystem` at 242.
- `isTrustedDevice`: `queryOneAsSystem` at 254; `executeAsSystem` at 259.

### src/lib/server/module-access.ts

- `resolveModuleAccessRequest`: `queryOneAsSystem` at 105.

### src/lib/server/module-emergency.ts

- `withEmergencyOperation`: `getPool` at 47.
- `resolvePlatformAdminActor`: `queryOneAsSystem` at 118.
- `assertSwitchableModule`: `queryOneAsSystem` at 128.
- `selectTenants`: `queryAsSystem` at 137, 138.
- `platformAdminIds`: `queryAsSystem` at 164.
- `<callback>`: `queryOneAsSystem` at 179, 186; `queryAsSystem` at 182, 235.
- `<callback>`: `queryOneAsSystem` at 257, 320; `queryAsSystem` at 259.
- `listModuleEmergencies`: `queryAsSystem` at 337.

### src/lib/server/module-entitlements.ts

- `processModuleTrials`: `queryAsSystem` at 287.

### src/lib/server/module-health.ts

- `notifyAdmins`: `queryAsSystem` at 331.
- `tenantsDueForHealthCheck`: `queryAsSystem` at 384.
- `listModuleHealthAcrossTenants`: `queryAsSystem` at 400, 408.

### src/lib/server/next-best-action.ts

- `processDueNextBestActionRefresh`: `queryAsSystem` at 1030, 1041.

### src/lib/server/notification-reader.ts

- `findNotificationRecipients`: `queryAsSystem` at 29.
- `readForSubscriber`: `queryAsSystem` at 53.

### src/lib/server/notifications.ts

- `createPlatformAdminNotification`: `executeAsSystem` at 71.

### src/lib/server/password-policy.ts

- `passwordRuleForResetToken`: `queryOneAsSystem` at 69.
- `passwordTransaction`: `withClient` at 100.
- `lockPasswordUser`: `queryOneAsSystem` at 124.
- `requestPasswordResetByEmail`: `queryOneAsSystem` at 234; `executeAsSystem` at 245, 246.
- `resetPasswordWithToken`: `queryOneAsSystem` at 270.
- `checkSuspiciousLogin`: `queryAsSystem` at 305; `queryOneAsSystem` at 308.

### src/lib/server/platform-actor.ts

- `requireSavedPlatformAdmin`: `queryOneAsSystem` at 8.

### src/lib/server/platform-alert-outbox.ts

- `discover`: `queryAsSystem` at 55.
- `deliver`: `withClient` at 82.

### src/lib/server/plivo.ts

- `plivoNonceAlreadyUsed`: `queryOneAsSystem` at 122.
- `rememberPlivoNonce`: `executeAsSystem` at 126.

### src/lib/server/privileged-actions.ts

- `getPlatformSecuritySettings`: `queryOneAsSystem` at 56.
- `updatePlatformSecuritySettings`: `executeAsSystem` at 64.
- `approvePrivilegedActionRequest`: `queryOneAsSystem` at 172; `executeAsSystem` at 191, 194.
- `rejectPrivilegedActionRequest`: `queryOneAsSystem` at 208; `executeAsSystem` at 219.
- `claimApprovedImpersonation`: `queryOneAsSystem` at 237; `executeAsSystem` at 246.

### src/lib/server/realtime-notifications.ts

- `<callback>`: `getRealtimePool` at 84.

### src/lib/server/secret-backfill.ts

- `encryptPlaintextSecrets`: `queryAsSystem` at 28, 41, 54, 62, 70, 86, 96; `executeAsSystem` at 34, 49, 60, 67, 82, 92, 101.

### src/lib/server/security-policy.ts

- `listSecurityPolicies`: `queryAsSystem` at 91; `queryOneAsSystem` at 99.
- `getSecurityPolicyForTenantProvisioning`: `queryOneAsSystem` at 194.
- `getEffectiveSecurityPolicyForAuthUser`: `queryOneAsSystem` at 207.

### src/lib/server/self-learning-scoring.ts

- `processDueScheduledScoringRetraining`: `queryAsSystem` at 1400.

### src/lib/server/sessions.ts

- `createUserSession`: `executeAsSystem` at 71.
- `enforceMaxConcurrentSessions`: `queryAsSystem` at 90; `executeAsSystem` at 98.
- `validateSession`: `queryOneAsSystem` at 115.
- `touchSessionIfStale`: `executeAsSystem` at 135.
- `revokeAllSessionsForUser`: `executeAsSystem` at 196.
- `listImpersonationSessions`: `queryAsSystem` at 226.
- `markImpersonationSessionReviewed`: `queryOneAsSystem` at 242.
- `countAuditActionsDuringSession`: `queryOneAsSystem` at 262.

### src/lib/server/system-health.ts

- `checkDatabase`: `queryOneAsSystem` at 25.
- `failedJobsLastDay`: `queryOneAsSystem` at 73.

### src/lib/server/telephony-call-updates.ts

- `receiveCallUpdateForSetting`: `queryOneAsSystem` at 276.

### src/lib/server/tenant-suspension.ts

- `pauseCampaignsForSuspension`: `queryAsSystem` at 34.
- `releaseWorkspaceAfterSuspension`: `queryAsSystem` at 60, 69, 84, 99, 110, 119, 139, 149.

### src/lib/server/transfer-recovery.ts

- `recoverStaleTransfers`: `queryAsSystem` at 13, 17.

### src/lib/server/user-management-context.ts

- `withUserManagementContext`: `queryOneAsSystem` at 36.

### src/lib/server/voice-bot-calls.ts

- `voiceBotsOnFor`: `queryOneAsSystem` at 94.
- `holidaySet`: `queryAsSystem` at 101.
- `loadActor`: `queryOneAsSystem` at 111, 118.
- `blockCall`: `executeAsSystem` at 221.
- `deferCall`: `executeAsSystem` at 226.
- `dispatchVoiceBotCalls`: `queryAsSystem` at 234, 244; `queryOneAsSystem` at 241, 252.
- `<callback>`: `executeAsSystem` at 266.
- `checkBeforeDialling`: `queryOneAsSystem` at 276, 283, 286, 300, 308.
- `expireStaleCalls`: `executeAsSystem` at 319, 328; `queryAsSystem` at 324, 333.
- `placeVoiceBotCall`: `queryOneAsSystem` at 349, 369; `executeAsSystem` at 388, 390, 394.
- `findVoiceBotCall`: `queryOneAsSystem` at 401.
- `botAnswerXml`: `queryOneAsSystem` at 410, 411; `executeAsSystem` at 412.
- `handleBotHangup`: `executeAsSystem` at 438, 445, 446; `queryOneAsSystem` at 448.
- `handleBotMachine`: `executeAsSystem` at 456.
- `transferTargets`: `queryOneAsSystem` at 473, 475; `queryAsSystem` at 480.
- `requestVoiceBotTransfer`: `queryOneAsSystem` at 499, 505, 514; `executeAsSystem` at 511, 527, 537.
- `botTransferXml`: `queryOneAsSystem` at 546; `executeAsSystem` at 548.
- `botTransferDialStatusXml`: `executeAsSystem` at 562, 564.
- `transferFailedXml`: `executeAsSystem` at 572.
- `signedLineAudio`: `queryOneAsSystem` at 599.
- `createInboundLead`: `executeAsSystem` at 760, 761.
- `processVoiceBotCall`: `queryOneAsSystem` at 772; `executeAsSystem` at 782.
- `processClaimedCall`: `queryOneAsSystem` at 791, 794, 826; `executeAsSystem` at 797, 846, 849, 874, 878, 888, 897.
- `inboundBotForNumber`: `queryOneAsSystem` at 959.
- `startInboundBotCall`: `queryOneAsSystem` at 980, 985, 991, 1004, 1011; `executeAsSystem` at 1001, 1005, 1012.
- `recordPhoneAsSystem`: `queryOneAsSystem` at 1024, 1031.
- `queueVoiceBotCallAsSystem`: `queryOneAsSystem` at 1043, 1050, 1051; `executeAsSystem` at 1054.
- `callChainEnded`: `queryOneAsSystem` at 1067; `executeAsSystem` at 1074, 1082.
- `queueEnquiryVoiceBotCall`: `queryOneAsSystem` at 1092.
- `feedBotCampaigns`: `queryAsSystem` at 1108, 1117; `queryOneAsSystem` at 1115.

### src/lib/server/voice-bot-knowledge.ts

- `catalogText`: `queryAsSystem` at 257, 267, 273, 284, 298, 300.
- `processKnowledgeSource`: `queryOneAsSystem` at 336, 371; `executeAsSystem` at 367, 390; `withTransaction(null)` at 375.
- `knowledgeForCall`: `queryAsSystem` at 432.
- `refreshDueKnowledge`: `queryAsSystem` at 472; `executeAsSystem` at 480.

### src/lib/server/voice-bot-sessions.ts

- `issueCallStreamUrl`: `queryOneAsSystem` at 230.
- `claimVoiceBotSession`: `queryOneAsSystem` at 250, 256.
- `activeSession`: `queryOneAsSystem` at 300.
- `endVoiceBotSession`: `executeAsSystem` at 362.

### src/lib/server/voice-providers.ts

- `claudeSpendThisMonth`: `queryOneAsSystem` at 73.
- `voiceCharactersThisMonth`: `queryAsSystem` at 240.
- `alertPaidVoiceOnce`: `queryOneAsSystem` at 283.
- `tenantAdminIds`: `queryAsSystem` at 367.
- `usageMeters`: `queryAsSystem` at 415.
- `alertNearFreeLimit`: `queryOneAsSystem` at 448.
- `recordProviderUsage`: `executeAsSystem` at 470; `queryOneAsSystem` at 485, 511.

### src/lib/server/webhook-outbox.ts

- `processWebhookOutboxRow`: `queryOneAsSystem` at 346.
- `processWebhookOutbox`: `queryAsSystem` at 370.

### src/lib/server/workspace-networks.ts

- `getWorkspaceNetworkPolicy`: `queryOneAsSystem` at 91.
- `roleIsPartner`: `queryOneAsSystem` at 116.
- `auditRefusal`: `executeAsSystem` at 158.
## Script sites — inspection only

These include generated fixture/smoke and utility callers; listing a script does not approve running it against normal development or production. Raw pg import/constructor and DB-setting references are separately emitted by the scanner; not every script DB operation passes through these helpers.

| Script | Matched sites |
|---|---:|
| [scripts/access-hardening-smoke.ts](../../scripts/access-hardening-smoke.ts) | 1 |
| [scripts/activity-history-schema-smoke.ts](../../scripts/activity-history-schema-smoke.ts) | 1 |
| [scripts/activity-history-smoke.ts](../../scripts/activity-history-smoke.ts) | 1 |
| [scripts/activity-scope-smoke.ts](../../scripts/activity-scope-smoke.ts) | 1 |
| [scripts/app-signing-rotation-smoke.ts](../../scripts/app-signing-rotation-smoke.ts) | 1 |
| [scripts/application-document-smoke.ts](../../scripts/application-document-smoke.ts) | 1 |
| [scripts/application-eligibility-gate-smoke.ts](../../scripts/application-eligibility-gate-smoke.ts) | 1 |
| [scripts/application-eligibility-smoke.ts](../../scripts/application-eligibility-smoke.ts) | 1 |
| [scripts/application-phase-one-smoke.ts](../../scripts/application-phase-one-smoke.ts) | 1 |
| [scripts/application-reminder-smoke.ts](../../scripts/application-reminder-smoke.ts) | 1 |
| [scripts/application-workflow-smoke.ts](../../scripts/application-workflow-smoke.ts) | 1 |
| [scripts/archive-items-smoke.ts](../../scripts/archive-items-smoke.ts) | 1 |
| [scripts/archive-owner-smoke.ts](../../scripts/archive-owner-smoke.ts) | 1 |
| [scripts/archive-smoke.ts](../../scripts/archive-smoke.ts) | 1 |
| [scripts/audience-batches-smoke.ts](../../scripts/audience-batches-smoke.ts) | 1 |
| [scripts/automation-drafts-smoke.ts](../../scripts/automation-drafts-smoke.ts) | 1 |
| [scripts/automation-engine-smoke.ts](../../scripts/automation-engine-smoke.ts) | 1 |
| [scripts/automation-event-backlog-smoke.ts](../../scripts/automation-event-backlog-smoke.ts) | 1 |
| [scripts/automation-queue-lease-smoke.ts](../../scripts/automation-queue-lease-smoke.ts) | 1 |
| [scripts/automation-step-handlers-smoke.ts](../../scripts/automation-step-handlers-smoke.ts) | 1 |
| [scripts/automation-workflow-audit.ts](../../scripts/automation-workflow-audit.ts) | 1 |
| [scripts/call-queue-access-smoke.ts](../../scripts/call-queue-access-smoke.ts) | 1 |
| [scripts/campaign-drafts-smoke.ts](../../scripts/campaign-drafts-smoke.ts) | 1 |
| [scripts/campaign-launch-atomic-smoke.ts](../../scripts/campaign-launch-atomic-smoke.ts) | 1 |
| [scripts/case-points-fixes-smoke.ts](../../scripts/case-points-fixes-smoke.ts) | 1 |
| [scripts/ci-seed.ts](../../scripts/ci-seed.ts) | 1 |
| [scripts/contextual-prefill-smoke.ts](../../scripts/contextual-prefill-smoke.ts) | 1 |
| [scripts/custom-fields-smoke.ts](../../scripts/custom-fields-smoke.ts) | 1 |
| [scripts/dashboard-drafts-smoke.ts](../../scripts/dashboard-drafts-smoke.ts) | 1 |
| [scripts/demo-seed-smoke.ts](../../scripts/demo-seed-smoke.ts) | 1 |
| [scripts/demo/db.ts](../../scripts/demo/db.ts) | 1 |
| [scripts/duplicate-rules-smoke.ts](../../scripts/duplicate-rules-smoke.ts) | 1 |
| [scripts/encrypt-secrets-at-rest.ts](../../scripts/encrypt-secrets-at-rest.ts) | 1 |
| [scripts/flags-into-modules-smoke.ts](../../scripts/flags-into-modules-smoke.ts) | 1 |
| [scripts/forgot-password-smoke.ts](../../scripts/forgot-password-smoke.ts) | 1 |
| [scripts/form-drafts-smoke.ts](../../scripts/form-drafts-smoke.ts) | 1 |
| [scripts/form-duplicates-smoke.ts](../../scripts/form-duplicates-smoke.ts) | 1 |
| [scripts/form-save-smoke.ts](../../scripts/form-save-smoke.ts) | 1 |
| [scripts/form-submit-side-effects-smoke.ts](../../scripts/form-submit-side-effects-smoke.ts) | 1 |
| [scripts/ip-allowlist-smoke.ts](../../scripts/ip-allowlist-smoke.ts) | 1 |
| [scripts/journey-exit-smoke.ts](../../scripts/journey-exit-smoke.ts) | 1 |
| [scripts/jsonb-lists-smoke.ts](../../scripts/jsonb-lists-smoke.ts) | 1 |
| [scripts/knowledge-base-integrity-smoke.ts](../../scripts/knowledge-base-integrity-smoke.ts) | 1 |
| [scripts/lead-list-paging-smoke.ts](../../scripts/lead-list-paging-smoke.ts) | 1 |
| [scripts/lead-list-scope-smoke.ts](../../scripts/lead-list-scope-smoke.ts) | 1 |
| [scripts/lead-statuses-smoke.ts](../../scripts/lead-statuses-smoke.ts) | 1 |
| [scripts/lib/communications-p0-boundaries.ts](../../scripts/lib/communications-p0-boundaries.ts) | 1 |
| [scripts/lib/delegated-api-key-check.ts](../../scripts/lib/delegated-api-key-check.ts) | 1 |
| [scripts/lib/function-permission-check.ts](../../scripts/lib/function-permission-check.ts) | 2 |
| [scripts/lib/inbound-hmac-check.ts](../../scripts/lib/inbound-hmac-check.ts) | 1 |
| [scripts/lib/module-emergency-check.ts](../../scripts/lib/module-emergency-check.ts) | 1 |
| [scripts/lib/platform-bootstrap-check.ts](../../scripts/lib/platform-bootstrap-check.ts) | 4 |
| [scripts/module-defaults-smoke.ts](../../scripts/module-defaults-smoke.ts) | 1 |
| [scripts/module-emergency-smoke.ts](../../scripts/module-emergency-smoke.ts) | 1 |
| [scripts/module-health-smoke.ts](../../scripts/module-health-smoke.ts) | 1 |
| [scripts/module-lifecycle-smoke.ts](../../scripts/module-lifecycle-smoke.ts) | 1 |
| [scripts/module-switches-smoke.ts](../../scripts/module-switches-smoke.ts) | 1 |
| [scripts/my-call-campaigns-smoke.ts](../../scripts/my-call-campaigns-smoke.ts) | 1 |
| [scripts/opportunity-bulk-delete-smoke.ts](../../scripts/opportunity-bulk-delete-smoke.ts) | 1 |
| [scripts/partner-password-smoke.ts](../../scripts/partner-password-smoke.ts) | 1 |
| [scripts/payout-queues-smoke.ts](../../scripts/payout-queues-smoke.ts) | 1 |
| [scripts/phone-normalization-v2-smoke.ts](../../scripts/phone-normalization-v2-smoke.ts) | 1 |
| [scripts/phone-standardization-smoke.ts](../../scripts/phone-standardization-smoke.ts) | 1 |
| [scripts/playbook-usage-smoke.ts](../../scripts/playbook-usage-smoke.ts) | 1 |
| [scripts/plivo-smoke.ts](../../scripts/plivo-smoke.ts) | 1 |
| [scripts/record-feed-smoke.ts](../../scripts/record-feed-smoke.ts) | 1 |
| [scripts/report-drafts-smoke.ts](../../scripts/report-drafts-smoke.ts) | 1 |
| [scripts/report-scope-smoke.ts](../../scripts/report-scope-smoke.ts) | 1 |
| [scripts/report-sweeps-smoke.ts](../../scripts/report-sweeps-smoke.ts) | 1 |
| [scripts/retention-smoke.ts](../../scripts/retention-smoke.ts) | 1 |
| [scripts/secrets-at-rest-smoke.ts](../../scripts/secrets-at-rest-smoke.ts) | 1 |
| [scripts/session-revocation-smoke.ts](../../scripts/session-revocation-smoke.ts) | 1 |
| [scripts/smart-view-server-smoke.ts](../../scripts/smart-view-server-smoke.ts) | 1 |
| [scripts/smart-view-tasks-payouts-smoke.ts](../../scripts/smart-view-tasks-payouts-smoke.ts) | 1 |
| [scripts/snippet-expansion-smoke.ts](../../scripts/snippet-expansion-smoke.ts) | 1 |
| [scripts/stages-smoke.ts](../../scripts/stages-smoke.ts) | 1 |
| [scripts/system-activity-smoke.ts](../../scripts/system-activity-smoke.ts) | 1 |
| [scripts/tasks-page-smoke.ts](../../scripts/tasks-page-smoke.ts) | 1 |
| [scripts/tasks-scope-smoke.ts](../../scripts/tasks-scope-smoke.ts) | 1 |
| [scripts/team-members-smoke.ts](../../scripts/team-members-smoke.ts) | 1 |
| [scripts/template-approval-smoke.ts](../../scripts/template-approval-smoke.ts) | 1 |
| [scripts/tenant-admin-roles-smoke.ts](../../scripts/tenant-admin-roles-smoke.ts) | 2 |
| [scripts/tenant-provisioning-smoke.ts](../../scripts/tenant-provisioning-smoke.ts) | 1 |
| [scripts/tenant-suspend-audit-smoke.ts](../../scripts/tenant-suspend-audit-smoke.ts) | 1 |
| [scripts/unsubscribe-smoke.ts](../../scripts/unsubscribe-smoke.ts) | 1 |
| [scripts/usage-limits-smoke.ts](../../scripts/usage-limits-smoke.ts) | 1 |
| [scripts/voice-bot-calls-smoke.ts](../../scripts/voice-bot-calls-smoke.ts) | 1 |
| [scripts/voice-bot-dashboard-smoke.ts](../../scripts/voice-bot-dashboard-smoke.ts) | 1 |
| [scripts/voice-bot-knowledge-smoke.ts](../../scripts/voice-bot-knowledge-smoke.ts) | 1 |
| [scripts/voice-bot-sessions-smoke.ts](../../scripts/voice-bot-sessions-smoke.ts) | 2 |
| [scripts/voice-bot-triggers-smoke.ts](../../scripts/voice-bot-triggers-smoke.ts) | 1 |
| [scripts/voice-bots-smoke.ts](../../scripts/voice-bots-smoke.ts) | 1 |
| [scripts/worker.ts](../../scripts/worker.ts) | 2 |
| [scripts/workspace-today-smoke.ts](../../scripts/workspace-today-smoke.ts) | 1 |

## Scope cross-check and omissions

A companion text search for `withClient`, `getRealtimePool`, `new Client`, `new Pool`, DB URLs and system helpers confirms the two additional owner access wrappers: A03 delivery uses `withClient`, and the shared realtime listener uses `getRealtimePool`. The source pg Pool constructors are confined to `db/pool.ts`. SQL migrations/bootstrap, raw client queries, dynamically computed names and external SQL consumers need separate catalog/caller review. CommonJS `require("pg")` import locations are collected; type-unresolved constructor aliases are not a complete raw-client flow analysis.

Prior narrower counts (356 sites / 53 source files) are historical, not an equal-scope diff. Ordinary helpers and supplied clients can perform privileged work without a system-helper name; context variables may be null at runtime even when no literal null occurs. See the matrix for B08/B09-A/B09-B/B09-C/B09-D/B10/B11/B12 local remediation, one remaining literal-null source transaction and source-only candidates.

## B13 ordinary-client scope

[SCIM mutation composition](B13_SCIM_MUTATION_CONTRACT.md) adds no new owner/system source call. Its private ordinary transaction and optional-client user/team/session/audit effects are outside the explicit privileged-call count. A static zero increase does not certify those paths; the default native fixture now checks saved authority, required-effect rollback and concurrent/waiting behavior. The additional script site is a held owner-pool slot in the generated test, not production authority.

## B14 ordinary-client scope

[Key rotation and approved completion](B14_API_KEY_ROTATION_CONTRACT.md) add ordinary exact-key tenant transactions; saved platform support reuses the existing private reader. No additional explicit system/owner source site. Native fixture adds a held owner-pool control (106 script sites total). Ordinary client reads/locks/audits and deferred approval semantics need their actual native checks; the static count does not certify them or authorize service access.
