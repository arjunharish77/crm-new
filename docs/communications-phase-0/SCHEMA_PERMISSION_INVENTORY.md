# P0 generated-schema permission inventory

**B14/A04/P0-26, 12 December:** no persistent schema change. Existing ApiKey/PrivilegedActionRequest/SecurityPolicy/tenant audit fields support atomic rotation, version-bound approval and requester completion. Generated key/request/policy/actor/fault fixtures are cleaned/restored before the unchanged **272-table/one-sequence/49-invoker** capture. CRM-only row-lock/DML grants are not communications-service permissions; no secret table access is approved for that service. [Contract](B14_API_KEY_ROTATION_CONTRACT.md).

**B13/P0-25, 12 December:** no persistent schema change. Generated SCIM users/teams/roles/keys/mappings/sessions/reset/device/log/audit rows and required-effect fault triggers/functions are cleaned/restored before capture; catalog remains **272 tables/one sequence/49 invoker routines**. Fixture locking needs selected UPDATE permissions on existing CRM Tenant/TenantFeature/ApiKey/domain tables; these are not service grants or permission to expose secrets. [Contract and scope](B13_SCIM_MUTATION_CONTRACT.md).

**B12/P0-24, 12 December:** persistent schema unchanged; generated key/feature state and metadata-fault trigger/function are cleaned/restored before capture. Catalog remains 272 tables/one sequence/49 non-system invoker routines. Fixture SELECT/UPDATE on ApiKey proves CRM policy/metadata isolation; it does not authorize a future communications service to read API-key secrets or update credentials. Last-used application SQL is now ordinary exact-tenant scoped DML. [Contract/limits](B12_DELEGATED_API_KEY_CONTRACT.md).

**B10/P0-23, 12 December:** no persistent schema change. Worker scope/fault/future-report fixture functions/triggers and generated messages/reports/events are removed before catalog capture; 272 tables/one sequence/49 non-system invoker routines remain. Native fixture grants include Tenant UPDATE for `FOR SHARE` locking and selected message/report DML; these are not future-service grants. Resolve the actual least-privilege service/CRM operation contract separately. [B10 contract and permission limit](B10_COMMUNICATION_WORKER_CONTRACT.md).

**B11/P0-22, 12 December:** existing schema unchanged; exact INBOUND_WEBHOOK secret projection and verified callback are TypeScript. Worker/ingress fixtures clean generated settings/messages/events before capture; catalog remains 272 tables/one sequence/49 non-system invoker routines. Fixture-only grants do not authorize future service access to IntegrationSetting secrets. [Contract/limits](B11_INBOUND_HMAC_CONTRACT.md).

**B09-D/P0-21, 12 December:** no persistent schema/grant change. Emergency fault functions and generated operator/account rows are removed before capture. Root advisory locks/private target transactions are application code, not new SQL routines. Fixture-only test grants are not a future-service allowlist. [Contract and limits](B09_EMERGENCY_CONTROL_CONTRACT.md).

**B09-C/P0-20, 12 December:** no persistent schema/grant change. Bootstrap fault/scope functions and generated global accounts are removed before capture. Catalog remains 272 tables, one sequence, 49 non-system invoker routines; the fixed owner bootstrap body is TypeScript, not a new SQL SECURITY DEFINER. [Contract and remaining emergency boundary](B09_PLATFORM_BOOTSTRAP_CONTRACT.md).

**B09-B/P0-19, 12 December:** persistent schema unchanged. Provisioning fault/barrier functions and bootstrap control Role/User/PlatformAdmin rows are removed before metadata capture. Current fixture still has 272 public tables, one sequence and 49 non-system invoker routines. Fixture seed/membership grants are not service/production permissions. [Contract](B09_TENANT_PROVISIONING_CONTRACT.md).

**B09-A/P0-18, 12 December:** persistent schema unchanged. The expanded audit again reports 272 public tables, one sequence and 49 non-system invoker routines after dropping generated module-fault functions and removing provisioning-control seeds in dependency order. New fixture grants are not a production/service allowlist. [Module contract and remaining B09 work](B09_PLATFORM_MODULE_CONTRACT.md).

**B08/P0-17, 12 December:** no persistent DDL/object-grant change. Refreshed native audit retains this 272-table/49-routine catalogue; generated password fault/barrier trigger functions are dropped before metadata capture. [Password mutation contract/limits](B08_PASSWORD_WRITE_CONTRACT.md). These remain fixture facts, not VPS verification.

**11 December 2026 — fresh disposable PostgreSQL 16.14 fixture, bootstrap and forward migrations through 0167.** No production or normal-dev catalog query. Read [the principal/object matrix](SYSTEM_CALLER_PERMISSION_MATRIX.md) before using this inventory. This is metadata, not a grant script.

The future communications principal has **no installed role/grants**. Every object below is denied by default in the proposed design until an exact-purpose permission is reviewed and tested. RLS enabled does not imply record/field authorization or permission to give the service that table. No application rows, credentials, tokens or private content are recorded.

## Relations

272 public tables; 265 RLS enabled; none forced. One sequence; no application views/materialized views in this fixture. A missing direct tenant column may be covered by an ID/parent relation policy, or may be global: inspect actual DDL before classification. Nullable tenant rows need explicit per-domain treatment.

| Schema / relation | Kind | RLS | Forced | Direct tenant column | Nullable tenant |
|---|---|---|---|---|---|
| `public.Activity` | table | Yes | No | `tenantId` | No |
| `public.ActivityReminder` | table | Yes | No | `tenantId` | No |
| `public.ActivityType` | table | Yes | No | `tenantId` | No |
| `public.AgentAvailability` | table | Yes | No | `tenantId` | No |
| `public.AiPromptTemplate` | table | Yes | No | `tenantId` | No |
| `public.AiProviderSettings` | table | Yes | No | `tenantId` | No |
| `public.AiUsageLog` | table | Yes | No | `tenantId` | No |
| `public.ApiKey` | table | Yes | No | `tenantId` | No |
| `public.Application` | table | Yes | No | `tenantId` | No |
| `public.ApplicationChecklist` | table | Yes | No | `tenantId` | No |
| `public.ApplicationDecision` | table | Yes | No | `tenantId` | No |
| `public.ApplicationDocument` | table | Yes | No | `tenantId` | No |
| `public.ApplicationDocumentReminder` | table | Yes | No | `tenantId` | No |
| `public.ApplicationNumberCounter` | table | Yes | No | `tenantId` | No |
| `public.ApplicationNumberRule` | table | Yes | No | `tenantId` | No |
| `public.ApplicationOffer` | table | Yes | No | `tenantId` | No |
| `public.ApplicationPaymentMilestone` | table | Yes | No | `tenantId` | No |
| `public.ApplicationStage` | table | Yes | No | `tenantId` | No |
| `public.ApplicationStageHistory` | table | Yes | No | `tenantId` | No |
| `public.AssignmentLog` | table | Yes | No | `tenantId` | No |
| `public.AssignmentRule` | table | Yes | No | `tenantId` | No |
| `public.AuditLog` | table | Yes | No | `tenantId` | No |
| `public.AuditLogComment` | table | Yes | No | `tenantId` | No |
| `public.AutomationEnrollmentJob` | table | Yes | No | `tenantId` | No |
| `public.AutomationEventBacklog` | table | Yes | No | `tenantId` | No |
| `public.AutomationEventBacklog_seq_seq` | sequence | No | No | None | N/A |
| `public.AutomationExecution` | table | Yes | No | `tenantId` | No |
| `public.AutomationOutbox` | table | Yes | No | `tenantId` | No |
| `public.AutomationQueue` | table | Yes | No | `tenantId` | No |
| `public.AutomationV2` | table | Yes | No | `tenantId` | No |
| `public.AutomationVersion` | table | Yes | No | `tenantId` | No |
| `public.Badge` | table | Yes | No | `tenantId` | No |
| `public.CalculatedFieldDefinition` | table | Yes | No | `tenantId` | No |
| `public.CalculatedMetric` | table | Yes | No | `tenantId` | No |
| `public.CallCampaign` | table | Yes | No | `tenantId` | No |
| `public.CallCampaignMember` | table | Yes | No | `tenantId` | No |
| `public.CallDisposition` | table | Yes | No | `tenantId` | No |
| `public.CallScript` | table | Yes | No | `tenantId` | No |
| `public.CallScriptVersion` | table | Yes | No | `tenantId` | No |
| `public.Campus` | table | Yes | No | `tenantId` | No |
| `public.Case` | table | Yes | No | `tenantId` | No |
| `public.CaseAnalyticsSnapshot` | table | Yes | No | `tenantId` | No |
| `public.CaseAssignmentLog` | table | Yes | No | `tenantId` | No |
| `public.CaseAttachment` | table | Yes | No | `tenantId` | No |
| `public.CaseComment` | table | Yes | No | `tenantId` | No |
| `public.CaseInboundAddress` | table | Yes | No | `tenantId` | No |
| `public.CaseInboundMessage` | table | Yes | No | `tenantId` | No |
| `public.CaseMacro` | table | Yes | No | `tenantId` | No |
| `public.CasePriority` | table | Yes | No | `tenantId` | No |
| `public.CaseQueue` | table | Yes | No | `tenantId` | No |
| `public.CaseQueueMembership` | table | Yes | No | `tenantId` | No |
| `public.CaseSlaPolicy` | table | Yes | No | `tenantId` | No |
| `public.CaseStatus` | table | Yes | No | `tenantId` | No |
| `public.CaseSurveyResponse` | table | Yes | No | `tenantId` | No |
| `public.CaseType` | table | Yes | No | `tenantId` | No |
| `public.CatalogVersion` | table | Yes | No | `tenantId` | No |
| `public.CommissionLedger` | table | Yes | No | `tenantId` | No |
| `public.CommissionRule` | table | Yes | No | `tenantId` | No |
| `public.CommunicationConsent` | table | Yes | No | `tenantId` | No |
| `public.CommunicationConsentHistory` | table | Yes | No | `tenantId` | No |
| `public.CommunicationDeliveryEvent` | table | Yes | No | `tenantId` | No |
| `public.CommunicationOutbox` | table | Yes | No | `tenantId` | No |
| `public.CommunicationProviderConfig` | table | Yes | No | `tenantId` | No |
| `public.CommunicationSuppression` | table | Yes | No | `tenantId` | No |
| `public.CommunicationTemplate` | table | Yes | No | `tenantId` | No |
| `public.Course` | table | Yes | No | `tenantId` | No |
| `public.CustomFieldValue` | table | Yes | No | `tenantId` | No |
| `public.CustomReport` | table | Yes | No | `tenantId` | No |
| `public.CustomReportVersion` | table | Yes | No | `tenantId` | No |
| `public.DailyMetric` | table | Yes | No | `tenantId` | No |
| `public.DashboardLayoutSnapshot` | table | Yes | No | `tenantId` | No |
| `public.DashboardTab` | table | Yes | No | `tenantId` | No |
| `public.DashboardTabVersion` | table | Yes | No | `tenantId` | No |
| `public.DashboardWidget` | table | Yes | No | `tenantId` | No |
| `public.DataQualityScorecard` | table | Yes | No | `tenantId` | No |
| `public.DataRetentionPolicy` | table | Yes | No | `tenantId` | Yes |
| `public.DedupeMatch` | table | Yes | No | `tenantId` | No |
| `public.DedupeMatchRule` | table | Yes | No | `tenantId` | No |
| `public.DispositionGroup` | table | Yes | No | `tenantId` | No |
| `public.DispositionOutcome` | table | Yes | No | `tenantId` | No |
| `public.DistributionAvailability` | table | Yes | No | `tenantId` | No |
| `public.DistributionCondition` | table | Yes | No | `tenantId` | No |
| `public.DistributionQuota` | table | Yes | No | `tenantId` | No |
| `public.DistributionRuleSet` | table | Yes | No | `tenantId` | No |
| `public.DistributionSimulation` | table | Yes | No | `tenantId` | No |
| `public.DistributionTarget` | table | Yes | No | `tenantId` | No |
| `public.DomainEventOutbox` | table | Yes | No | `tenantId` | No |
| `public.DuplicateRule` | table | Yes | No | `tenantId` | No |
| `public.EligibilityRule` | table | Yes | No | `tenantId` | No |
| `public.EmailLog` | table | Yes | No | `tenantId` | No |
| `public.Enrollment` | table | Yes | No | `tenantId` | No |
| `public.ExportRequest` | table | Yes | No | `tenantId` | No |
| `public.ExportSensitiveFieldRule` | table | Yes | No | `tenantId` | No |
| `public.ExportTemplate` | table | Yes | No | `tenantId` | No |
| `public.ExternalIntegration` | table | Yes | No | `tenantId` | No |
| `public.ExternalPushAttempt` | table | Yes | No | `tenantId` | No |
| `public.FeePlan` | table | Yes | No | `tenantId` | No |
| `public.FieldDefinition` | table | Yes | No | `tenantId` | No |
| `public.FieldDefinitionVersion` | table | Yes | No | `tenantId` | No |
| `public.FieldDependencyRule` | table | Yes | No | `tenantId` | No |
| `public.FieldGroup` | table | Yes | No | `tenantId` | No |
| `public.FieldPermissionV2` | table | Yes | No | None | N/A |
| `public.FieldValidationRule` | table | Yes | No | `tenantId` | No |
| `public.FileObject` | table | Yes | No | `tenantId` | No |
| `public.Form` | table | Yes | No | `tenantId` | No |
| `public.FormProgressEvent` | table | Yes | No | `tenantId` | No |
| `public.FormSubmission` | table | Yes | No | `tenantId` | No |
| `public.FormVersion` | table | Yes | No | `tenantId` | No |
| `public.GDPRRequest` | table | Yes | No | `tenantId` | No |
| `public.GamificationPointsLedger` | table | Yes | No | `tenantId` | No |
| `public.GamificationRedemption` | table | Yes | No | `tenantId` | No |
| `public.GamificationRule` | table | Yes | No | `tenantId` | No |
| `public.GamificationSettings` | table | Yes | No | `tenantId` | No |
| `public.ImportJob` | table | Yes | No | `tenantId` | No |
| `public.ImportTemplate` | table | Yes | No | `tenantId` | No |
| `public.InboundWebhookEvent` | table | Yes | No | `tenantId` | No |
| `public.Intake` | table | Yes | No | `tenantId` | No |
| `public.IntegrationSetting` | table | Yes | No | `tenantId` | Yes |
| `public.JobDeadLetter` | table | No | No | `tenantId` | Yes |
| `public.KnowledgeBaseArticle` | table | Yes | No | `tenantId` | No |
| `public.KnowledgeBaseArticleFeedback` | table | Yes | No | `tenantId` | No |
| `public.KnowledgeBaseCategory` | table | Yes | No | `tenantId` | No |
| `public.LayoutDefinition` | table | Yes | No | `tenantId` | No |
| `public.Lead` | table | Yes | No | `tenantId` | No |
| `public.LeadList` | table | Yes | No | `tenantId` | Yes |
| `public.LeadListMember` | table | Yes | No | `tenantId` | Yes |
| `public.LeadScoringRule` | table | Yes | No | `tenantId` | No |
| `public.LeadStatusDefinition` | table | Yes | No | `tenantId` | No |
| `public.MarketingAttributionTouch` | table | Yes | No | `tenantId` | No |
| `public.MarketingCampaign` | table | Yes | No | `tenantId` | No |
| `public.MarketingCampaignRecipient` | table | Yes | No | `tenantId` | No |
| `public.MarketingCampaignStep` | table | Yes | No | `tenantId` | No |
| `public.MarketingCostEntry` | table | Yes | No | `tenantId` | No |
| `public.MarketingFatigueSettings` | table | Yes | No | `tenantId` | No |
| `public.MarketingJourney` | table | Yes | No | `tenantId` | No |
| `public.MarketingJourneyEnrollment` | table | Yes | No | `tenantId` | No |
| `public.MarketingJourneyVersion` | table | Yes | No | `tenantId` | No |
| `public.MarketingPreference` | table | Yes | No | `tenantId` | No |
| `public.MarketingSnippet` | table | Yes | No | `tenantId` | No |
| `public.MarketplaceApp` | table | Yes | No | `tenantId` | No |
| `public.MarketplaceAppAction` | table | Yes | No | `tenantId` | No |
| `public.MarketplaceAppActionRun` | table | Yes | No | `tenantId` | No |
| `public.MarketplaceAppReport` | table | Yes | No | `tenantId` | No |
| `public.MarketplaceAppReportCache` | table | Yes | No | `tenantId` | No |
| `public.MarketplaceAppTenantBlock` | table | Yes | No | `tenantId` | No |
| `public.MarketplaceAppVersion` | table | Yes | No | `tenantId` | No |
| `public.MergeAudit` | table | Yes | No | `tenantId` | No |
| `public.MessagingSettings` | table | Yes | No | `tenantId` | No |
| `public.Metric` | table | Yes | No | `tenantId` | No |
| `public.MfaBackupCode` | table | Yes | No | `tenantId` | Yes |
| `public.ModuleAccessRequest` | table | Yes | No | `tenantId` | No |
| `public.ModuleBundle` | table | No | No | None | N/A |
| `public.ModuleEmergency` | table | No | No | None | N/A |
| `public.ModuleEmergencyTenant` | table | Yes | No | `tenantId` | No |
| `public.ModulePausedItem` | table | Yes | No | `tenantId` | No |
| `public.NextBestActionCandidate` | table | Yes | No | `tenantId` | No |
| `public.NextBestActionDecisionLog` | table | Yes | No | `tenantId` | No |
| `public.NextBestActionFeedback` | table | Yes | No | `tenantId` | No |
| `public.NextBestActionRecommendation` | table | Yes | No | `tenantId` | No |
| `public.NextBestActionRule` | table | Yes | No | `tenantId` | No |
| `public.NextBestActionStrategy` | table | Yes | No | `tenantId` | No |
| `public.Note` | table | Yes | No | `tenantId` | No |
| `public.Notification` | table | Yes | No | `tenantId` | Yes |
| `public.ObjectDefinition` | table | Yes | No | `tenantId` | No |
| `public.ObjectPermission` | table | Yes | No | `tenantId` | No |
| `public.ObjectRelationship` | table | Yes | No | `tenantId` | No |
| `public.Opportunity` | table | Yes | No | `tenantId` | No |
| `public.OpportunityStageHistory` | table | Yes | No | `tenantId` | No |
| `public.OpportunityType` | table | Yes | No | `tenantId` | No |
| `public.PartnerChangeRequest` | table | Yes | No | `tenantId` | No |
| `public.PartnerInvoice` | table | Yes | No | `tenantId` | No |
| `public.PartnerInvoiceTemplate` | table | Yes | No | `tenantId` | No |
| `public.PartnerOrganization` | table | Yes | No | `tenantId` | No |
| `public.PartnerPayoutSettings` | table | Yes | No | `tenantId` | No |
| `public.PartnerProfile` | table | Yes | No | `tenantId` | No |
| `public.PasswordHistory` | table | Yes | No | `tenantId` | Yes |
| `public.PasswordResetToken` | table | Yes | No | `tenantId` | Yes |
| `public.Payout` | table | Yes | No | `tenantId` | No |
| `public.PayoutCycle` | table | Yes | No | `tenantId` | No |
| `public.PayoutDispute` | table | Yes | No | `tenantId` | No |
| `public.PermissionTemplate` | table | Yes | No | `tenantId` | Yes |
| `public.PhoneNormalizationBackup` | table | Yes | No | `tenantId` | Yes |
| `public.PhoneNormalizationState` | table | Yes | No | None | N/A |
| `public.PlanUpgradeHistory` | table | Yes | No | `tenantId` | No |
| `public.PlatformAdmin` | table | No | No | None | N/A |
| `public.PlatformModule` | table | No | No | None | N/A |
| `public.PlatformSecuritySettings` | table | No | No | None | N/A |
| `public.PrivacyRequest` | table | Yes | No | `tenantId` | No |
| `public.PrivilegedActionRequest` | table | Yes | No | `tenantId` | Yes |
| `public.ProductCatalog` | table | Yes | No | `tenantId` | No |
| `public.Program` | table | Yes | No | `tenantId` | No |
| `public.RecordScore` | table | Yes | No | `tenantId` | No |
| `public.RecordScoreHistory` | table | Yes | No | `tenantId` | No |
| `public.RecordShare` | table | Yes | No | `tenantId` | No |
| `public.RecordVisibilityRule` | table | Yes | No | `tenantId` | No |
| `public.ReportAnnotation` | table | Yes | No | `tenantId` | No |
| `public.ReportDefinition` | table | Yes | No | `tenantId` | Yes |
| `public.ReportEmailDelivery` | table | Yes | No | `tenantId` | No |
| `public.ReportRefreshJob` | table | Yes | No | `tenantId` | No |
| `public.ReportRefreshState` | table | Yes | No | `tenantId` | No |
| `public.ReportRollup` | table | Yes | No | `tenantId` | No |
| `public.ReportSchedule` | table | Yes | No | `tenantId` | No |
| `public.ReportingOutbox` | table | Yes | No | `tenantId` | No |
| `public.RequestIdempotencyKey` | table | Yes | No | `tenantId` | No |
| `public.Role` | table | Yes | No | `tenantId` | Yes |
| `public.SalesGroup` | table | Yes | No | `tenantId` | No |
| `public.SalesGroupMember` | table | Yes | No | `tenantId` | No |
| `public.SchemaMigration` | table | No | No | None | N/A |
| `public.ScholarshipRule` | table | Yes | No | `tenantId` | No |
| `public.ScimSyncLog` | table | Yes | No | `tenantId` | No |
| `public.ScoringFeatureCatalog` | table | Yes | No | `tenantId` | No |
| `public.ScoringFeatureSnapshot` | table | Yes | No | `tenantId` | No |
| `public.ScoringManualOverride` | table | Yes | No | `tenantId` | No |
| `public.ScoringModel` | table | Yes | No | `tenantId` | No |
| `public.ScoringModelVersion` | table | Yes | No | `tenantId` | No |
| `public.ScoringSettings` | table | Yes | No | `tenantId` | No |
| `public.ScoringTrainingRun` | table | Yes | No | `tenantId` | No |
| `public.SearchOutbox` | table | Yes | No | `tenantId` | No |
| `public.SecurityPolicy` | table | Yes | No | `tenantId` | Yes |
| `public.SenderIdentity` | table | Yes | No | `tenantId` | No |
| `public.Specialization` | table | Yes | No | `tenantId` | No |
| `public.StageDefinition` | table | Yes | No | `tenantId` | No |
| `public.Task` | table | Yes | No | `tenantId` | No |
| `public.TaskChecklistItem` | table | Yes | No | `tenantId` | No |
| `public.TaskDependency` | table | Yes | No | `tenantId` | No |
| `public.TaskPlaybook` | table | Yes | No | `tenantId` | No |
| `public.TaskPlaybookApplication` | table | Yes | No | `tenantId` | No |
| `public.TaskPlaybookItem` | table | Yes | No | `tenantId` | No |
| `public.TaskSlaBreach` | table | Yes | No | `tenantId` | No |
| `public.TaskSlaPolicy` | table | Yes | No | `tenantId` | No |
| `public.Team` | table | Yes | No | `tenantId` | Yes |
| `public.TeamMember` | table | Yes | No | `tenantId` | Yes |
| `public.TelephonyCallLog` | table | Yes | No | `tenantId` | Yes |
| `public.TelephonyWebhookNonce` | table | Yes | No | `tenantId` | No |
| `public.Tenant` | table | Yes | No | None | N/A |
| `public.TenantAppDelivery` | table | Yes | No | `tenantId` | No |
| `public.TenantAppEventSubscription` | table | Yes | No | `tenantId` | No |
| `public.TenantAppFieldMapping` | table | Yes | No | `tenantId` | No |
| `public.TenantAppHealth` | table | Yes | No | `tenantId` | No |
| `public.TenantAppInstall` | table | Yes | No | `tenantId` | No |
| `public.TenantAppPermissionGrant` | table | Yes | No | `tenantId` | No |
| `public.TenantAppSecret` | table | Yes | No | `tenantId` | No |
| `public.TenantAppSyncConfig` | table | Yes | No | `tenantId` | No |
| `public.TenantAppSyncRun` | table | Yes | No | `tenantId` | No |
| `public.TenantAppUsage` | table | Yes | No | `tenantId` | No |
| `public.TenantConfig` | table | Yes | No | `tenantId` | No |
| `public.TenantFeature` | table | Yes | No | `tenantId` | No |
| `public.TenantModuleAuditLog` | table | Yes | No | `tenantId` | No |
| `public.TenantModuleEntitlement` | table | Yes | No | `tenantId` | No |
| `public.TenantModuleHealth` | table | Yes | No | `tenantId` | No |
| `public.TenantModuleHealthAlert` | table | Yes | No | `tenantId` | No |
| `public.TenantUsageAlert` | table | Yes | No | `tenantId` | No |
| `public.TenantUsageCounter` | table | Yes | No | `tenantId` | No |
| `public.TenantUsageLimit` | table | Yes | No | `tenantId` | No |
| `public.TrustedDevice` | table | Yes | No | `tenantId` | Yes |
| `public.University` | table | Yes | No | `tenantId` | No |
| `public.User` | table | Yes | No | `tenantId` | Yes |
| `public.UserBadge` | table | Yes | No | `tenantId` | No |
| `public.UserSession` | table | Yes | No | `tenantId` | Yes |
| `public.VoiceBot` | table | Yes | No | `tenantId` | No |
| `public.VoiceBotCall` | table | Yes | No | `tenantId` | No |
| `public.VoiceBotHoliday` | table | Yes | No | `tenantId` | No |
| `public.VoiceBotKnowledgeChunk` | table | Yes | No | `tenantId` | No |
| `public.VoiceBotKnowledgeSource` | table | Yes | No | `tenantId` | No |
| `public.VoiceBotNumber` | table | Yes | No | `tenantId` | No |
| `public.VoiceBotSession` | table | Yes | No | `tenantId` | No |
| `public.VoiceBotStopList` | table | Yes | No | `tenantId` | No |
| `public.VoiceProviderAlert` | table | Yes | No | `tenantId` | No |
| `public.VoiceProviderDailyUsage` | table | Yes | No | `tenantId` | No |
| `public.VoiceProviderSettings` | table | Yes | No | `tenantId` | No |
| `public.VoiceProviderUsage` | table | Yes | No | `tenantId` | No |
| `public.WebhookOutbox` | table | Yes | No | `tenantId` | No |
| `public.WebhookSubscription` | table | Yes | No | `tenantId` | No |

## Routines

49 routines across public/auth; none SECURITY DEFINER. EXECUTE below is the generated runtime role’s function ACL after the fixture checks, **not** a service grant or proof of namespace access. Schema USAGE is separate. Trigger-only routines also require their correct invocation context. Public execution defaults and invoker functions do not justify bulk service grants.

| Routine / identity arguments | Security | Fixture EXECUTE | Fixture schema USAGE |
|---|---|---|---|
| `auth.jwt()` | Invoker | Yes | No |
| `public.ack_automation_event(p_id text)` | Invoker | No | Yes |
| `public.ack_domain_event(p_id text)` | Invoker | No | Yes |
| `public.ack_search_event(p_id text)` | Invoker | No | Yes |
| `public.crm_duplicate_field_sql(field text)` | Invoker | Yes | Yes |
| `public.crm_duplicate_key(record jsonb, fields text[])` | Invoker | Yes | Yes |
| `public.crm_enforce_duplicate_rules()` | Invoker | Yes | Yes |
| `public.crm_lead_status_category(p_tenant text, p_status text)` | Invoker | Yes | Yes |
| `public.crm_lead_status_key(p_status text)` | Invoker | Yes | Yes |
| `public.crm_opportunity_closed_at()` | Invoker | Yes | Yes |
| `public.fetch_pending_automation_events(p_limit integer)` | Invoker | No | Yes |
| `public.fetch_pending_domain_events(p_limit integer)` | Invoker | No | Yes |
| `public.fetch_pending_search_events(p_limit integer)` | Invoker | No | Yes |
| `public.get_user_by_email(p_email text)` | Invoker | No | Yes |
| `public.get_user_by_id(p_id text)` | Invoker | No | Yes |
| `public.gin_extract_query_trgm(text, internal, smallint, internal, internal, internal, internal)` | Invoker | Yes | Yes |
| `public.gin_extract_value_trgm(text, internal)` | Invoker | Yes | Yes |
| `public.gin_trgm_consistent(internal, smallint, text, integer, internal, internal, internal, internal)` | Invoker | Yes | Yes |
| `public.gin_trgm_triconsistent(internal, smallint, text, integer, internal, internal, internal)` | Invoker | Yes | Yes |
| `public.gtrgm_compress(internal)` | Invoker | Yes | Yes |
| `public.gtrgm_consistent(internal, text, smallint, oid, internal)` | Invoker | Yes | Yes |
| `public.gtrgm_decompress(internal)` | Invoker | Yes | Yes |
| `public.gtrgm_distance(internal, text, smallint, oid, internal)` | Invoker | Yes | Yes |
| `public.gtrgm_in(cstring)` | Invoker | Yes | Yes |
| `public.gtrgm_options(internal)` | Invoker | Yes | Yes |
| `public.gtrgm_out(gtrgm)` | Invoker | Yes | Yes |
| `public.gtrgm_penalty(internal, internal, internal)` | Invoker | Yes | Yes |
| `public.gtrgm_picksplit(internal, internal)` | Invoker | Yes | Yes |
| `public.gtrgm_same(gtrgm, gtrgm, internal)` | Invoker | Yes | Yes |
| `public.gtrgm_union(internal, internal)` | Invoker | Yes | Yes |
| `public.notify_crm_notification_insert()` | Invoker | Yes | Yes |
| `public.prevent_commission_ledger_mutation()` | Invoker | Yes | Yes |
| `public.prevent_gamification_ledger_mutation()` | Invoker | Yes | Yes |
| `public.set_limit(real)` | Invoker | Yes | Yes |
| `public.show_limit()` | Invoker | Yes | Yes |
| `public.show_trgm(text)` | Invoker | Yes | Yes |
| `public.similarity(text, text)` | Invoker | Yes | Yes |
| `public.similarity_dist(text, text)` | Invoker | Yes | Yes |
| `public.similarity_op(text, text)` | Invoker | Yes | Yes |
| `public.strict_word_similarity(text, text)` | Invoker | Yes | Yes |
| `public.strict_word_similarity_commutator_op(text, text)` | Invoker | Yes | Yes |
| `public.strict_word_similarity_dist_commutator_op(text, text)` | Invoker | Yes | Yes |
| `public.strict_word_similarity_dist_op(text, text)` | Invoker | Yes | Yes |
| `public.strict_word_similarity_op(text, text)` | Invoker | Yes | Yes |
| `public.word_similarity(text, text)` | Invoker | Yes | Yes |
| `public.word_similarity_commutator_op(text, text)` | Invoker | Yes | Yes |
| `public.word_similarity_dist_commutator_op(text, text)` | Invoker | Yes | Yes |
| `public.word_similarity_dist_op(text, text)` | Invoker | Yes | Yes |
| `public.word_similarity_op(text, text)` | Invoker | Yes | Yes |

## Schemas, extensions and defaults

- `public`: generated CRM owner has USAGE/CREATE; generated runtime has USAGE, no explicit CREATE. Not a proposed future service grant.
- `auth`: default owner-only schema ACL; compatibility `auth.jwt()` is an invoker empty-JSON stub in fresh bootstrap, not real authentication. Function EXECUTE and schema USAGE differ.
- Extensions: `pg_trgm` 1.6 in public; `plpgsql` 1.0 in pg_catalog. Actual production extension/version inventory remains open.
- Two explicit creator default-ACL entries in the fixture: public tables grant CRM owner SELECT/INSERT/UPDATE/DELETE; public sequences grant CRM owner USAGE/SELECT/UPDATE. No explicit function-default row; existing implicit function EXECUTE defaults were not rewritten by 0167.
- Runtime role inheritance is tested by the earlier owner/privileged/function group probes, not by an all-production-membership census. Database CONNECT/TEMP, predefined capabilities, external consumers and all migration creators still require release review.

Regenerate metadata through `--audit-boundaries` in the existing [disposable harness](../../scripts/communications-p0-isolation-check.ts). See its [safe prerequisites](AGENT_HANDOFF.md#commands-and-their-side-effects); never use a production/tunnel/normal-dev admin target. The [audit helper](../../scripts/lib/auth-platform-transition-check.ts) emits only catalogs after its generated-data transition probes. No future role is created from this file.
