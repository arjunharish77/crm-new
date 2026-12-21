# Archive map

Every old document moved on 22 Dec 2026 from its old location into the git-ignored `docs-archive/` folder (repo root of `crm/`), with the new doc(s) that now cover it. Paths in "Old path" are relative to `/Users/arjunh/Documents/crm/crm` unless absolute. The archive mirrors the old layout: `docs-archive/crm-repo/docs/…` (old `docs/`), `docs-archive/crm-repo/root/…` (old repo-root files and the `crm-audit-bundle*`/`handoff_v2` folders), `docs-archive/crm-repo/apps-unnatividya-docs/…` (old `apps/unnatividya/docs/`), `docs-archive/outer-workspace/…` (old outer-workspace docs). Read the archive only when the new docs are unclear; then fix the new doc. Code comments that mention an old path can be looked up here.

## Kept in place (not archived)

| Path | Why kept |
|---|---|
| `README.md`, `AGENTS.md`, `CLAUDE.md` (repo root) | Owner decision 3; refreshed (README rewritten, AGENTS.md documentation section replaced) |
| `docs/runbooks/BACKUP_AND_RESTORE.md`, `REBUILD_ON_NEW_HOST.md`, `RESTRICTED_LOGIN_RELEASE.md`, `SECRET_KEYS.md` | Named by scripts, `deploy.sh`, keyring/backup scripts and `.env.example` files; refreshed |
| `deploy/vps/README.md`, `deploy/aws/p1/README.md`, `ml-service/README.md`, `voice-bot/README.md`, `public/brand/README.md`, `tests/fixtures/communications/README.md` | Component READMEs (owner decision 3); refreshed where facts were wrong |
| `ui-audit-2026-09/` (1,543 files, git-ignored) | Output folder of the `scripts/ui-*.cjs` browser smokes; `scripts/ui-ai-report-smoke.cjs` reads `ui-audit-2026-09/ai-report-extended-fixed/results.json`. Its `BROWSER_REVIEW.md` is summarised in [ui-design-system.md](crm/modules/ui-design-system.md) |
| `apps/unnatividya/docs/FACTS_RECHECK_2026-11-30.json` | Read by the website CI smoke `apps/unnatividya/scripts/prepared-updates-batch-smoke.mts`; summarised in [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/AGENTS.md`, `apps/unnatividya/CLAUDE.md` | Owner decision 2; pointer to the new website doc added |
| `apps/unnatividya/design_handoff_unnati_vidya/` | Design asset package (owner decision 2) |
| `/Users/arjunh/Documents/crm/docs/crm-commercial-pricing-sheet.{md,docx,pdf,html}`, `generate-pricing-docs.js` | Owner decision 4; referenced from [CRM.md](crm/CRM.md) |

## Moved files

### crm repo `docs/` (248 files)

| Old path | Archive path | Covered by |
|---|---|---|
| `docs/UI_BACKEND_PARITY_AND_ML_AUDIT.md` | `docs-archive/crm-repo/docs/UI_BACKEND_PARITY_AND_ML_AUDIT.md` | [ui-design-system.md](crm/modules/ui-design-system.md), [ai-ml.md](crm/modules/ai-ml.md) |
| `docs/TENANT_BRANDING_AND_CUSTOM_DOMAINS.md` | `docs-archive/crm-repo/docs/TENANT_BRANDING_AND_CUSTOM_DOMAINS.md` | [branding-domains.md](crm/modules/branding-domains.md) |
| `docs/UI_UX_IMPROVEMENT_PLAN.md` | `docs-archive/crm-repo/docs/UI_UX_IMPROVEMENT_PLAN.md` | [ui-design-system.md](crm/modules/ui-design-system.md) |
| `docs/UI_UX_ROUND_2_PLAN.md` | `docs-archive/crm-repo/docs/UI_UX_ROUND_2_PLAN.md` | [ui-design-system.md](crm/modules/ui-design-system.md) |
| `docs/TELEPHONY_CUSTOM_CONNECTOR.md` | `docs-archive/crm-repo/docs/TELEPHONY_CUSTOM_CONNECTOR.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/TENANT_BRANDING_HANDOFF.md` | `docs-archive/crm-repo/docs/TENANT_BRANDING_HANDOFF.md` | [branding-domains.md](crm/modules/branding-domains.md) |
| `docs/PHONE_NUMBER_STANDARD.md` | `docs-archive/crm-repo/docs/PHONE_NUMBER_STANDARD.md` | [core-records.md](crm/modules/core-records.md) |
| `docs/VOICE_BOT_PLAN.md` | `docs-archive/crm-repo/docs/VOICE_BOT_PLAN.md` | [voice-bot.md](crm/modules/voice-bot.md) |
| `docs/CRM_CREATE_API.md` | `docs-archive/crm-repo/docs/CRM_CREATE_API.md` | [integrations-api.md](crm/modules/integrations-api.md) |
| `docs/PLIVO_CONNECTOR_SETUP.md` | `docs-archive/crm-repo/docs/PLIVO_CONNECTOR_SETUP.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/VOICE_BOT_ONLINE_MANIPAL_MUJ_SMU_KNOWLEDGE.md` | `docs-archive/crm-repo/docs/VOICE_BOT_ONLINE_MANIPAL_MUJ_SMU_KNOWLEDGE.md` | [voice-bot.md](crm/modules/voice-bot.md) |
| `docs/DIRECT_POSTGRES_SUPABASE_INVENTORY.md` | `docs-archive/crm-repo/docs/DIRECT_POSTGRES_SUPABASE_INVENTORY.md` | [OPERATIONS.md](ops/OPERATIONS.md), [CRM.md](crm/CRM.md) |
| `docs/PHASE_A_STOP_SHIP_PLAN.md` | `docs-archive/crm-repo/docs/PHASE_A_STOP_SHIP_PLAN.md` | [CRM.md](crm/CRM.md), [BACKLOG.md](crm/BACKLOG.md), [access-permissions.md](crm/modules/access-permissions.md), [core-records.md](crm/modules/core-records.md) |
| `docs/VPS_DEPLOYMENT.md` | `docs-archive/crm-repo/docs/VPS_DEPLOYMENT.md` | [OPERATIONS.md](ops/OPERATIONS.md), [CRM.md](crm/CRM.md) |
| `docs/UI_UX_CONSOLIDATED_REVIEW_2026-12-14.md` | `docs-archive/crm-repo/docs/UI_UX_CONSOLIDATED_REVIEW_2026-12-14.md` | [ui-design-system.md](crm/modules/ui-design-system.md), [branding-domains.md](crm/modules/branding-domains.md) |
| `docs/Unnatify_Communications_Engineering_Spec.md` | `docs-archive/crm-repo/docs/Unnatify_Communications_Engineering_Spec.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/UI_UX_FINDINGS_BY_FILE.md` | `docs-archive/crm-repo/docs/UI_UX_FINDINGS_BY_FILE.md` | [ui-design-system.md](crm/modules/ui-design-system.md) |
| `docs/VPS_UPGRADE_2026_09.md` | `docs-archive/crm-repo/docs/VPS_UPGRADE_2026_09.md` | [OPERATIONS.md](ops/OPERATIONS.md), [CRM.md](crm/CRM.md) |
| `docs/SETUP_REQUIREMENTS_GUIDE.md` | `docs-archive/crm-repo/docs/SETUP_REQUIREMENTS_GUIDE.md` | [OPERATIONS.md](ops/OPERATIONS.md), [integrations-api.md](crm/modules/integrations-api.md) |
| `docs/VOICE_BOT_ONLINE_MANIPAL_MUJ_SMU_RULES.md` | `docs-archive/crm-repo/docs/VOICE_BOT_ONLINE_MANIPAL_MUJ_SMU_RULES.md` | [voice-bot.md](crm/modules/voice-bot.md) |
| `docs/VPS_MODULE_EMERGENCY.md` | `docs-archive/crm-repo/docs/VPS_MODULE_EMERGENCY.md` | [platform-admin.md](crm/modules/platform-admin.md), [OPERATIONS.md](ops/OPERATIONS.md) |
| `docs/PHASE_B_PLAN.md` | `docs-archive/crm-repo/docs/PHASE_B_PLAN.md` | [security-secrets.md](crm/modules/security-secrets.md), [OPERATIONS.md](ops/OPERATIONS.md), [BACKLOG.md](crm/BACKLOG.md) |
| `docs/PRODUCT_READINESS_AUDIT.md` | `docs-archive/crm-repo/docs/PRODUCT_READINESS_AUDIT.md` | [CRM.md](crm/CRM.md), [BACKLOG.md](crm/BACKLOG.md) |
| `docs/VOICE_BOT_SETUP.md` | `docs-archive/crm-repo/docs/VOICE_BOT_SETUP.md` | [voice-bot.md](crm/modules/voice-bot.md) |
| `docs/PLATFORM_ADMIN_MODULE_REVIEW.md` | `docs-archive/crm-repo/docs/PLATFORM_ADMIN_MODULE_REVIEW.md` | [platform-admin.md](crm/modules/platform-admin.md), [OPERATIONS.md](ops/OPERATIONS.md) |
| `docs/COMMUNICATIONS_PHASE_0_AUDIT.md` | `docs-archive/crm-repo/docs/COMMUNICATIONS_PHASE_0_AUDIT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/ui-work-2026-12-16/PIECE-2-SEND-EMAIL-REPORT.md` | `docs-archive/crm-repo/docs/ui-work-2026-12-16/PIECE-2-SEND-EMAIL-REPORT.md` | [communications-email.md](crm/modules/communications-email.md), [ui-design-system.md](crm/modules/ui-design-system.md) |
| `docs/ui-work-2026-12-16/PIECE-3-UI-AUDIT.md` | `docs-archive/crm-repo/docs/ui-work-2026-12-16/PIECE-3-UI-AUDIT.md` | [communications-email.md](crm/modules/communications-email.md), [ui-design-system.md](crm/modules/ui-design-system.md) |
| `docs/ui-work-2026-12-16/PIECE-1-EXTERNAL-PUSH-REPORT.md` | `docs-archive/crm-repo/docs/ui-work-2026-12-16/PIECE-1-EXTERNAL-PUSH-REPORT.md` | [integrations-api.md](crm/modules/integrations-api.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/ui-work-2026-12-16/PIECE-4-IMPORT-WIZARD-REPORT.md` | `docs-archive/crm-repo/docs/ui-work-2026-12-16/PIECE-4-IMPORT-WIZARD-REPORT.md` | [data-import-export.md](crm/modules/data-import-export.md) |
| `docs/ui-work-2026-12-16/PIECE-3-BATCH-AB-REPORT.md` | `docs-archive/crm-repo/docs/ui-work-2026-12-16/PIECE-3-BATCH-AB-REPORT.md` | [communications-email.md](crm/modules/communications-email.md), [ui-design-system.md](crm/modules/ui-design-system.md) |
| `docs/ui-work-2026-12-16/PIECE-3-BATCH-C-REPORT.md` | `docs-archive/crm-repo/docs/ui-work-2026-12-16/PIECE-3-BATCH-C-REPORT.md` | [communications-email.md](crm/modules/communications-email.md), [ui-design-system.md](crm/modules/ui-design-system.md) |
| `docs/communications-p1/p1-1-service-skeleton.md` | `docs-archive/crm-repo/docs/communications-p1/p1-1-service-skeleton.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/RELEASE_RUNBOOK.md` | `docs-archive/crm-repo/docs/communications-p1/RELEASE_RUNBOOK.md` | [OPERATIONS.md](ops/OPERATIONS.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/p1-2-intent-outbox-dispatch.md` | `docs-archive/crm-repo/docs/communications-p1/p1-2-intent-outbox-dispatch.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/P1_PLAN.md` | `docs-archive/crm-repo/docs/communications-p1/P1_PLAN.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/LEDGER.md` | `docs-archive/crm-repo/docs/communications-p1/LEDGER.md` | [LEDGER.md](LEDGER.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/p1-4-auth-system-templates.md` | `docs-archive/crm-repo/docs/communications-p1/p1-4-auth-system-templates.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/p1-3-ses-adapter-events.md` | `docs-archive/crm-repo/docs/communications-p1/p1-3-ses-adapter-events.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/HANDOFF.md` | `docs-archive/crm-repo/docs/communications-p1/HANDOFF.md` | [communications-email.md](crm/modules/communications-email.md), [BACKLOG.md](crm/BACKLOG.md) |
| `docs/communications-p1/p1-5-aws-runbook.md` | `docs-archive/crm-repo/docs/communications-p1/p1-5-aws-runbook.md` | [OPERATIONS.md](ops/OPERATIONS.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/reports/WP-12A-PRODUCER-REPORT.md` | `docs-archive/crm-repo/docs/communications-p1/reports/WP-12A-PRODUCER-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/reports/WP-1-REPORT.md` | `docs-archive/crm-repo/docs/communications-p1/reports/WP-1-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/reports/P1-CRM-REVIEW.md` | `docs-archive/crm-repo/docs/communications-p1/reports/P1-CRM-REVIEW.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/reports/WP-5-RELEASE-REPORT.md` | `docs-archive/crm-repo/docs/communications-p1/reports/WP-5-RELEASE-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/reports/WP-7-REPORT.md` | `docs-archive/crm-repo/docs/communications-p1/reports/WP-7-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/reports/P1-4.7-CONSOLE-REPORT.md` | `docs-archive/crm-repo/docs/communications-p1/reports/P1-4.7-CONSOLE-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/reports/WP-10-REPORT.md` | `docs-archive/crm-repo/docs/communications-p1/reports/WP-10-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/reports/WP-6-REPORT.md` | `docs-archive/crm-repo/docs/communications-p1/reports/WP-6-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/reports/WP-3-REPORT.md` | `docs-archive/crm-repo/docs/communications-p1/reports/WP-3-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/reports/WP-4-WP-2-REPORT.md` | `docs-archive/crm-repo/docs/communications-p1/reports/WP-4-WP-2-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/reports/WP-8-REPORT.md` | `docs-archive/crm-repo/docs/communications-p1/reports/WP-8-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/reports/WP-5-REPORT.md` | `docs-archive/crm-repo/docs/communications-p1/reports/WP-5-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/reports/SIMULATOR-ACCEPTANCE-REPORT.md` | `docs-archive/crm-repo/docs/communications-p1/reports/SIMULATOR-ACCEPTANCE-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/reports/WIRING-WP7-WP8-REPORT.md` | `docs-archive/crm-repo/docs/communications-p1/reports/WIRING-WP7-WP8-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/reports/WP-9-REPORT.md` | `docs-archive/crm-repo/docs/communications-p1/reports/WP-9-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/reports/P1-4.7-RESOLUTION-REPORT.md` | `docs-archive/crm-repo/docs/communications-p1/reports/P1-4.7-RESOLUTION-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/reports/M3-FENCE-REPORT.md` | `docs-archive/crm-repo/docs/communications-p1/reports/M3-FENCE-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p1/reports/REVIEW-FIXES-REPORT.md` | `docs-archive/crm-repo/docs/communications-p1/reports/REVIEW-FIXES-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-phase-0/B16_B17_COMMUNICATION_PRODUCERS_CONTRACT.md` | `docs-archive/crm-repo/docs/communications-phase-0/B16_B17_COMMUNICATION_PRODUCERS_CONTRACT.md` | [communications-email.md](crm/modules/communications-email.md), [marketing.md](crm/modules/marketing.md) |
| `docs/communications-phase-0/B09_EMERGENCY_CONTROL_CONTRACT.md` | `docs-archive/crm-repo/docs/communications-phase-0/B09_EMERGENCY_CONTROL_CONTRACT.md` | [platform-admin.md](crm/modules/platform-admin.md), [security-secrets.md](crm/modules/security-secrets.md) |
| `docs/communications-phase-0/B20_VOICE_KNOWLEDGE_SCOPE_CONTRACT.md` | `docs-archive/crm-repo/docs/communications-phase-0/B20_VOICE_KNOWLEDGE_SCOPE_CONTRACT.md` | [voice-bot.md](crm/modules/voice-bot.md) |
| `docs/communications-phase-0/B21_PLATFORM_AUDIT_CONTRACT.md` | `docs-archive/crm-repo/docs/communications-phase-0/B21_PLATFORM_AUDIT_CONTRACT.md` | [platform-admin.md](crm/modules/platform-admin.md), [security-secrets.md](crm/modules/security-secrets.md) |
| `docs/communications-phase-0/B21_PLATFORM_AUDIT_DESIGN.md` | `docs-archive/crm-repo/docs/communications-phase-0/B21_PLATFORM_AUDIT_DESIGN.md` | [platform-admin.md](crm/modules/platform-admin.md), [security-secrets.md](crm/modules/security-secrets.md) |
| `docs/communications-phase-0/B18_B19_SYSTEM_AUTOMATIONS_CONTRACT.md` | `docs-archive/crm-repo/docs/communications-phase-0/B18_B19_SYSTEM_AUTOMATIONS_CONTRACT.md` | [automations.md](crm/modules/automations.md) |
| `docs/communications-phase-0/B15_API_KEY_ADMINISTRATION_CONTRACT.md` | `docs-archive/crm-repo/docs/communications-phase-0/B15_API_KEY_ADMINISTRATION_CONTRACT.md` | [integrations-api.md](crm/modules/integrations-api.md), [security-secrets.md](crm/modules/security-secrets.md) |
| `docs/communications-phase-0/P0_IMPLEMENTATION.md` | `docs-archive/crm-repo/docs/communications-phase-0/P0_IMPLEMENTATION.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-phase-0/B09_TENANT_PROVISIONING_CONTRACT.md` | `docs-archive/crm-repo/docs/communications-phase-0/B09_TENANT_PROVISIONING_CONTRACT.md` | [platform-admin.md](crm/modules/platform-admin.md), [security-secrets.md](crm/modules/security-secrets.md) |
| `docs/communications-phase-0/B10_COMMUNICATION_WORKER_CONTRACT.md` | `docs-archive/crm-repo/docs/communications-phase-0/B10_COMMUNICATION_WORKER_CONTRACT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-phase-0/B06_FUNCTION_PERMISSION_PLAN.md` | `docs-archive/crm-repo/docs/communications-phase-0/B06_FUNCTION_PERMISSION_PLAN.md` | [security-secrets.md](crm/modules/security-secrets.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-phase-0/B09_PLATFORM_MODULE_CONTRACT.md` | `docs-archive/crm-repo/docs/communications-phase-0/B09_PLATFORM_MODULE_CONTRACT.md` | [platform-admin.md](crm/modules/platform-admin.md), [security-secrets.md](crm/modules/security-secrets.md) |
| `docs/communications-phase-0/S3_COPY_TOOL_REPORT.md` | `docs-archive/crm-repo/docs/communications-phase-0/S3_COPY_TOOL_REPORT.md` | [OPERATIONS.md](ops/OPERATIONS.md), [security-secrets.md](crm/modules/security-secrets.md) |
| `docs/communications-phase-0/B13_SCIM_MUTATION_CONTRACT.md` | `docs-archive/crm-repo/docs/communications-phase-0/B13_SCIM_MUTATION_CONTRACT.md` | [integrations-api.md](crm/modules/integrations-api.md), [security-secrets.md](crm/modules/security-secrets.md) |
| `docs/communications-phase-0/PROGRESS.md` | `docs-archive/crm-repo/docs/communications-phase-0/PROGRESS.md` | [communications-email.md](crm/modules/communications-email.md), [LEDGER.md](LEDGER.md) |
| `docs/communications-phase-0/B04_PLATFORM_ALERT_OUTBOX_DESIGN.md` | `docs-archive/crm-repo/docs/communications-phase-0/B04_PLATFORM_ALERT_OUTBOX_DESIGN.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-phase-0/TRACEABILITY.md` | `docs-archive/crm-repo/docs/communications-phase-0/TRACEABILITY.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-phase-0/SYSTEM_CALLER_PERMISSION_MATRIX.md` | `docs-archive/crm-repo/docs/communications-phase-0/SYSTEM_CALLER_PERMISSION_MATRIX.md` | [security-secrets.md](crm/modules/security-secrets.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-phase-0/G2_SERVICE_PRINCIPAL_DESIGN.md` | `docs-archive/crm-repo/docs/communications-phase-0/G2_SERVICE_PRINCIPAL_DESIGN.md` | [security-secrets.md](crm/modules/security-secrets.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-phase-0/B08_PASSWORD_WRITE_CONTRACT.md` | `docs-archive/crm-repo/docs/communications-phase-0/B08_PASSWORD_WRITE_CONTRACT.md` | [security-secrets.md](crm/modules/security-secrets.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-phase-0/AGENT_HANDOFF.md` | `docs-archive/crm-repo/docs/communications-phase-0/AGENT_HANDOFF.md` | [communications-email.md](crm/modules/communications-email.md), [LEDGER.md](LEDGER.md) |
| `docs/communications-phase-0/RUNTIME_PERMISSION_REVIEW.md` | `docs-archive/crm-repo/docs/communications-phase-0/RUNTIME_PERMISSION_REVIEW.md` | [security-secrets.md](crm/modules/security-secrets.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-phase-0/B11_INBOUND_HMAC_CONTRACT.md` | `docs-archive/crm-repo/docs/communications-phase-0/B11_INBOUND_HMAC_CONTRACT.md` | [integrations-api.md](crm/modules/integrations-api.md), [security-secrets.md](crm/modules/security-secrets.md) |
| `docs/communications-phase-0/B09_PLATFORM_BOOTSTRAP_CONTRACT.md` | `docs-archive/crm-repo/docs/communications-phase-0/B09_PLATFORM_BOOTSTRAP_CONTRACT.md` | [platform-admin.md](crm/modules/platform-admin.md), [security-secrets.md](crm/modules/security-secrets.md) |
| `docs/communications-phase-0/B14_API_KEY_ROTATION_CONTRACT.md` | `docs-archive/crm-repo/docs/communications-phase-0/B14_API_KEY_ROTATION_CONTRACT.md` | [integrations-api.md](crm/modules/integrations-api.md), [security-secrets.md](crm/modules/security-secrets.md) |
| `docs/communications-phase-0/G5_CREDENTIAL_CONTRACT.md` | `docs-archive/crm-repo/docs/communications-phase-0/G5_CREDENTIAL_CONTRACT.md` | [security-secrets.md](crm/modules/security-secrets.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-phase-0/NOTIFICATION_ID_ROLLOUT.md` | `docs-archive/crm-repo/docs/communications-phase-0/NOTIFICATION_ID_ROLLOUT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-phase-0/B12_DELEGATED_API_KEY_CONTRACT.md` | `docs-archive/crm-repo/docs/communications-phase-0/B12_DELEGATED_API_KEY_CONTRACT.md` | [integrations-api.md](crm/modules/integrations-api.md), [security-secrets.md](crm/modules/security-secrets.md) |
| `docs/communications-phase-0/NEXT_AGENT_PROMPT.md` | `docs-archive/crm-repo/docs/communications-phase-0/NEXT_AGENT_PROMPT.md` | [communications-email.md](crm/modules/communications-email.md), [LEDGER.md](LEDGER.md) |
| `docs/communications-phase-0/SCHEMA_PERMISSION_INVENTORY.md` | `docs-archive/crm-repo/docs/communications-phase-0/SCHEMA_PERMISSION_INVENTORY.md` | [security-secrets.md](crm/modules/security-secrets.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-phase-0/NOTIFICATION_AUDIT_WRITE_CONTRACT.md` | `docs-archive/crm-repo/docs/communications-phase-0/NOTIFICATION_AUDIT_WRITE_CONTRACT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-phase-0/SYSTEM_CALLER_INVENTORY.md` | `docs-archive/crm-repo/docs/communications-phase-0/SYSTEM_CALLER_INVENTORY.md` | [security-secrets.md](crm/modules/security-secrets.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-phase-0/reports/G5_REDACTION_ROLLOUT_REPORT.md` | `docs-archive/crm-repo/docs/communications-phase-0/reports/G5_REDACTION_ROLLOUT_REPORT.md` | [security-secrets.md](crm/modules/security-secrets.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-phase-0/reports/G5_REDACTION_REPORT.md` | `docs-archive/crm-repo/docs/communications-phase-0/reports/G5_REDACTION_REPORT.md` | [security-secrets.md](crm/modules/security-secrets.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-phase-0/reports/G5_OPS_REPORT.md` | `docs-archive/crm-repo/docs/communications-phase-0/reports/G5_OPS_REPORT.md` | [security-secrets.md](crm/modules/security-secrets.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-phase-0/reports/G5_BACKUP_CANARY_REPORT.md` | `docs-archive/crm-repo/docs/communications-phase-0/reports/G5_BACKUP_CANARY_REPORT.md` | [security-secrets.md](crm/modules/security-secrets.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-phase-0/reports/G5_TELEPHONY_REVEAL_REPORT.md` | `docs-archive/crm-repo/docs/communications-phase-0/reports/G5_TELEPHONY_REVEAL_REPORT.md` | [telephony.md](crm/modules/telephony.md), [security-secrets.md](crm/modules/security-secrets.md) |
| `docs/communications-phase-0/reports/G5_REMAINING_REDACTION_REPORT.md` | `docs-archive/crm-repo/docs/communications-phase-0/reports/G5_REMAINING_REDACTION_REPORT.md` | [security-secrets.md](crm/modules/security-secrets.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-phase-0/reports/G5_CORE_REPORT.md` | `docs-archive/crm-repo/docs/communications-phase-0/reports/G5_CORE_REPORT.md` | [security-secrets.md](crm/modules/security-secrets.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/phase-b/b2-db-hardening.md` | `docs-archive/crm-repo/docs/phase-b/b2-db-hardening.md` | [security-secrets.md](crm/modules/security-secrets.md), [OPERATIONS.md](ops/OPERATIONS.md) |
| `docs/phase-b/b3-alerting-uptime.md` | `docs-archive/crm-repo/docs/phase-b/b3-alerting-uptime.md` | [OPERATIONS.md](ops/OPERATIONS.md) |
| `docs/phase-b/b1-backups-restore.md` | `docs-archive/crm-repo/docs/phase-b/b1-backups-restore.md` | [OPERATIONS.md](ops/OPERATIONS.md) |
| `docs/phase-b/b4-legal-privacy.md` | `docs-archive/crm-repo/docs/phase-b/b4-legal-privacy.md` | [security-secrets.md](crm/modules/security-secrets.md) |
| `docs/phase-b/LEDGER.md` | `docs-archive/crm-repo/docs/phase-b/LEDGER.md` | [LEDGER.md](LEDGER.md), [security-secrets.md](crm/modules/security-secrets.md), [OPERATIONS.md](ops/OPERATIONS.md) |
| `docs/phase-b/HANDOFF.md` | `docs-archive/crm-repo/docs/phase-b/HANDOFF.md` | [security-secrets.md](crm/modules/security-secrets.md), [OPERATIONS.md](ops/OPERATIONS.md) |
| `docs/phase-b/reports/B1-report.md` | `docs-archive/crm-repo/docs/phase-b/reports/B1-report.md` | [OPERATIONS.md](ops/OPERATIONS.md) |
| `docs/phase-b/reports/B2-3-4-5-report.md` | `docs-archive/crm-repo/docs/phase-b/reports/B2-3-4-5-report.md` | [security-secrets.md](crm/modules/security-secrets.md), [OPERATIONS.md](ops/OPERATIONS.md) |
| `docs/product-readiness-audit/04-ux-core.md` | `docs-archive/crm-repo/docs/product-readiness-audit/04-ux-core.md` | [ui-design-system.md](crm/modules/ui-design-system.md), [BACKLOG.md](crm/BACKLOG.md) |
| `docs/product-readiness-audit/06-ml-ai-voice.md` | `docs-archive/crm-repo/docs/product-readiness-audit/06-ml-ai-voice.md` | [ai-ml.md](crm/modules/ai-ml.md), [voice-bot.md](crm/modules/voice-bot.md) |
| `docs/product-readiness-audit/01-security.md` | `docs-archive/crm-repo/docs/product-readiness-audit/01-security.md` | [security-secrets.md](crm/modules/security-secrets.md), [BACKLOG.md](crm/BACKLOG.md) |
| `docs/product-readiness-audit/08-market-gaps.md` | `docs-archive/crm-repo/docs/product-readiness-audit/08-market-gaps.md` | [CRM.md](crm/CRM.md), [BACKLOG.md](crm/BACKLOG.md) |
| `docs/product-readiness-audit/03-frontend.md` | `docs-archive/crm-repo/docs/product-readiness-audit/03-frontend.md` | [ui-design-system.md](crm/modules/ui-design-system.md), [BACKLOG.md](crm/BACKLOG.md) |
| `docs/product-readiness-audit/07-ops-compliance.md` | `docs-archive/crm-repo/docs/product-readiness-audit/07-ops-compliance.md` | [OPERATIONS.md](ops/OPERATIONS.md), [security-secrets.md](crm/modules/security-secrets.md) |
| `docs/product-readiness-audit/02-backend.md` | `docs-archive/crm-repo/docs/product-readiness-audit/02-backend.md` | [BACKLOG.md](crm/BACKLOG.md), [CRM.md](crm/CRM.md) |
| `docs/product-readiness-audit/05-admin-saas.md` | `docs-archive/crm-repo/docs/product-readiness-audit/05-admin-saas.md` | [platform-admin.md](crm/modules/platform-admin.md), [BACKLOG.md](crm/BACKLOG.md) |
| `docs/communications-p3/P3_PLAN.md` | `docs-archive/crm-repo/docs/communications-p3/P3_PLAN.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p3/LEDGER.md` | `docs-archive/crm-repo/docs/communications-p3/LEDGER.md` | [LEDGER.md](LEDGER.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p3/HANDOFF.md` | `docs-archive/crm-repo/docs/communications-p3/HANDOFF.md` | [communications-email.md](crm/modules/communications-email.md), [BACKLOG.md](crm/BACKLOG.md) |
| `docs/communications-p3/reports/WP-3J-REPORT.md` | `docs-archive/crm-repo/docs/communications-p3/reports/WP-3J-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p3/reports/WP-3L-REPORT.md` | `docs-archive/crm-repo/docs/communications-p3/reports/WP-3L-REPORT.md` | [reports-analytics.md](crm/modules/reports-analytics.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p3/reports/WP-3A-REPORT.md` | `docs-archive/crm-repo/docs/communications-p3/reports/WP-3A-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p3/reports/WP-3K-REPORT.md` | `docs-archive/crm-repo/docs/communications-p3/reports/WP-3K-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p3/reports/WP-3F-REPORT.md` | `docs-archive/crm-repo/docs/communications-p3/reports/WP-3F-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p3/reports/WP-3P-FIXES-REPORT.md` | `docs-archive/crm-repo/docs/communications-p3/reports/WP-3P-FIXES-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p3/reports/WP-3M-REPORT.md` | `docs-archive/crm-repo/docs/communications-p3/reports/WP-3M-REPORT.md` | [data-import-export.md](crm/modules/data-import-export.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p3/reports/WP-3H-REPORT.md` | `docs-archive/crm-repo/docs/communications-p3/reports/WP-3H-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p3/reports/WP-3P-LOAD-REPORT.md` | `docs-archive/crm-repo/docs/communications-p3/reports/WP-3P-LOAD-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p3/reports/WP-3E-REPORT.md` | `docs-archive/crm-repo/docs/communications-p3/reports/WP-3E-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p3/reports/WP-3N-REPORT.md` | `docs-archive/crm-repo/docs/communications-p3/reports/WP-3N-REPORT.md` | [automations.md](crm/modules/automations.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p3/reports/WP-3C-REPORT.md` | `docs-archive/crm-repo/docs/communications-p3/reports/WP-3C-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p3/reports/WP-3I-REPORT.md` | `docs-archive/crm-repo/docs/communications-p3/reports/WP-3I-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p3/reports/WP-3D-REPORT.md` | `docs-archive/crm-repo/docs/communications-p3/reports/WP-3D-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p3/reports/WP-3O-REPORT.md` | `docs-archive/crm-repo/docs/communications-p3/reports/WP-3O-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p3/reports/WP-3B-REPORT.md` | `docs-archive/crm-repo/docs/communications-p3/reports/WP-3B-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/p2-1-tenant-domains.md` | `docs-archive/crm-repo/docs/communications-p2/p2-1-tenant-domains.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/P2_PLAN.md` | `docs-archive/crm-repo/docs/communications-p2/P2_PLAN.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/RELEASE_RUNBOOK_P2_P3.md` | `docs-archive/crm-repo/docs/communications-p2/RELEASE_RUNBOOK_P2_P3.md` | [OPERATIONS.md](ops/OPERATIONS.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/LEDGER.md` | `docs-archive/crm-repo/docs/communications-p2/LEDGER.md` | [LEDGER.md](LEDGER.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/EXIT_EVIDENCE.md` | `docs-archive/crm-repo/docs/communications-p2/EXIT_EVIDENCE.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/HANDOFF.md` | `docs-archive/crm-repo/docs/communications-p2/HANDOFF.md` | [communications-email.md](crm/modules/communications-email.md), [BACKLOG.md](crm/BACKLOG.md) |
| `docs/communications-p2/reports/DOMAIN-SETUP-REPORT.md` | `docs-archive/crm-repo/docs/communications-p2/reports/DOMAIN-SETUP-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/reports/WP-M-REPORT.md` | `docs-archive/crm-repo/docs/communications-p2/reports/WP-M-REPORT.md` | [reports-analytics.md](crm/modules/reports-analytics.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/reports/WP-F-REPORT.md` | `docs-archive/crm-repo/docs/communications-p2/reports/WP-F-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/reports/FINAL-GATE-REPORT.md` | `docs-archive/crm-repo/docs/communications-p2/reports/FINAL-GATE-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/reports/WP-K-REPORT.md` | `docs-archive/crm-repo/docs/communications-p2/reports/WP-K-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/reports/WP-A-REPORT.md` | `docs-archive/crm-repo/docs/communications-p2/reports/WP-A-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/reports/WP-L-REPORT.md` | `docs-archive/crm-repo/docs/communications-p2/reports/WP-L-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/reports/PROVISIONER-WIRING-REPORT.md` | `docs-archive/crm-repo/docs/communications-p2/reports/PROVISIONER-WIRING-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/reports/WP-G-REPORT.md` | `docs-archive/crm-repo/docs/communications-p2/reports/WP-G-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/reports/WP-J-REPORT.md` | `docs-archive/crm-repo/docs/communications-p2/reports/WP-J-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/reports/DKIM-RESTART-REPORT.md` | `docs-archive/crm-repo/docs/communications-p2/reports/DKIM-RESTART-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/reports/DNC-FLAGS-REPORT.md` | `docs-archive/crm-repo/docs/communications-p2/reports/DNC-FLAGS-REPORT.md` | [core-records.md](crm/modules/core-records.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/reports/P2-P3-REVIEW.md` | `docs-archive/crm-repo/docs/communications-p2/reports/P2-P3-REVIEW.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/reports/WP-I-REPORT.md` | `docs-archive/crm-repo/docs/communications-p2/reports/WP-I-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/reports/WP-N-REPORT.md` | `docs-archive/crm-repo/docs/communications-p2/reports/WP-N-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/reports/FINAL-GATE-FIXES-REPORT.md` | `docs-archive/crm-repo/docs/communications-p2/reports/FINAL-GATE-FIXES-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/reports/P2-P3-REVIEW-FIXES-REPORT.md` | `docs-archive/crm-repo/docs/communications-p2/reports/P2-P3-REVIEW-FIXES-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/communications-p2/reports/WP-H-REPORT.md` | `docs-archive/crm-repo/docs/communications-p2/reports/WP-H-REPORT.md` | [communications-email.md](crm/modules/communications-email.md) |
| `docs/ui-branding-2026-12-14/dashboard-settings-workspace-branding.png` | `docs-archive/crm-repo/docs/ui-branding-2026-12-14/dashboard-settings-workspace-branding.png` | [branding-domains.md](crm/modules/branding-domains.md) |
| `docs/ui-branding-2026-12-14/dashboard-settings-workspace.png` | `docs-archive/crm-repo/docs/ui-branding-2026-12-14/dashboard-settings-workspace.png` | [branding-domains.md](crm/modules/branding-domains.md) |
| `docs/ui-branding-2026-12-14/domain-dns-320.png` | `docs-archive/crm-repo/docs/ui-branding-2026-12-14/domain-dns-320.png` | [branding-domains.md](crm/modules/branding-domains.md) |
| `docs/ui-branding-2026-12-14/verification.json` | `docs-archive/crm-repo/docs/ui-branding-2026-12-14/verification.json` | [branding-domains.md](crm/modules/branding-domains.md) |
| `docs/ui-branding-2026-12-14/public-form-320.png` | `docs-archive/crm-repo/docs/ui-branding-2026-12-14/public-form-320.png` | [branding-domains.md](crm/modules/branding-domains.md) |
| `docs/ui-branding-2026-12-14/login-320.png` | `docs-archive/crm-repo/docs/ui-branding-2026-12-14/login-320.png` | [branding-domains.md](crm/modules/branding-domains.md) |
| `docs/phase-a/a3-automations.md` | `docs-archive/crm-repo/docs/phase-a/a3-automations.md` | [automations.md](crm/modules/automations.md) |
| `docs/phase-a/a7-activity-history.md` | `docs-archive/crm-repo/docs/phase-a/a7-activity-history.md` | [core-records.md](crm/modules/core-records.md) |
| `docs/phase-a/a5-data-settings.md` | `docs-archive/crm-repo/docs/phase-a/a5-data-settings.md` | [data-import-export.md](crm/modules/data-import-export.md), [platform-admin.md](crm/modules/platform-admin.md), [ai-ml.md](crm/modules/ai-ml.md) |
| `docs/phase-a/a1-auth.md` | `docs-archive/crm-repo/docs/phase-a/a1-auth.md` | [access-permissions.md](crm/modules/access-permissions.md), [security-secrets.md](crm/modules/security-secrets.md) |
| `docs/phase-a/a9-phone.md` | `docs-archive/crm-repo/docs/phase-a/a9-phone.md` | [core-records.md](crm/modules/core-records.md) |
| `docs/phase-a/a8-truthful-forms-ui.md` | `docs-archive/crm-repo/docs/phase-a/a8-truthful-forms-ui.md` | [core-records.md](crm/modules/core-records.md), [integrations-api.md](crm/modules/integrations-api.md) |
| `docs/phase-a/d-demo-prefill.md` | `docs-archive/crm-repo/docs/phase-a/d-demo-prefill.md` | [platform-admin.md](crm/modules/platform-admin.md), [core-records.md](crm/modules/core-records.md) |
| `docs/phase-a/t-telephony.md` | `docs-archive/crm-repo/docs/phase-a/t-telephony.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/phase-a/a4-messaging.md` | `docs-archive/crm-repo/docs/phase-a/a4-messaging.md` | [marketing.md](crm/modules/marketing.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/phase-a/a2-forms.md` | `docs-archive/crm-repo/docs/phase-a/a2-forms.md` | [integrations-api.md](crm/modules/integrations-api.md) |
| `docs/phase-a/a6-remaining.md` | `docs-archive/crm-repo/docs/phase-a/a6-remaining.md` | [security-secrets.md](crm/modules/security-secrets.md), [access-permissions.md](crm/modules/access-permissions.md) |
| `docs/phase-a/NEXT_AGENT_PROMPT.md` | `docs-archive/crm-repo/docs/phase-a/NEXT_AGENT_PROMPT.md` | [CRM.md](crm/CRM.md), [BACKLOG.md](crm/BACKLOG.md) |
| `docs/phase-a/HANDOFF.md` | `docs-archive/crm-repo/docs/phase-a/HANDOFF.md` | [CRM.md](crm/CRM.md), [BACKLOG.md](crm/BACKLOG.md) |
| `docs/phase-a/OWNER_SUMMARY.md` | `docs-archive/crm-repo/docs/phase-a/OWNER_SUMMARY.md` | [CRM.md](crm/CRM.md), [BACKLOG.md](crm/BACKLOG.md) |
| `docs/phase-a/work-log/pkg.sh` | `docs-archive/crm-repo/docs/phase-a/work-log/pkg.sh` | [WORKING_RULES.md](WORKING_RULES.md) |
| `docs/phase-a/work-log/CONSTRAINTS.md` | `docs-archive/crm-repo/docs/phase-a/work-log/CONSTRAINTS.md` | [WORKING_RULES.md](WORKING_RULES.md) |
| `docs/phase-a/work-log/mcube-research.md` | `docs-archive/crm-repo/docs/phase-a/work-log/mcube-research.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/phase-a/work-log/PARALLEL-RULES.md` | `docs-archive/crm-repo/docs/phase-a/work-log/PARALLEL-RULES.md` | [WORKING_RULES.md](WORKING_RULES.md) |
| `docs/phase-a/work-log/telephony-findings.md` | `docs-archive/crm-repo/docs/phase-a/work-log/telephony-findings.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/phase-a/work-log/LEDGER.md` | `docs-archive/crm-repo/docs/phase-a/work-log/LEDGER.md` | [LEDGER.md](LEDGER.md), [BACKLOG.md](crm/BACKLOG.md) |
| `docs/phase-a/work-log/snap.sh` | `docs-archive/crm-repo/docs/phase-a/work-log/snap.sh` | [WORKING_RULES.md](WORKING_RULES.md) |
| `docs/phase-a/work-log/brief.sh` | `docs-archive/crm-repo/docs/phase-a/work-log/brief.sh` | [WORKING_RULES.md](WORKING_RULES.md) |
| `docs/phase-a/work-log/final-review/common.md` | `docs-archive/crm-repo/docs/phase-a/work-log/final-review/common.md` | [ui-design-system.md](crm/modules/ui-design-system.md), [BACKLOG.md](crm/BACKLOG.md) |
| `docs/phase-a/work-log/final-review/messaging-phone.md` | `docs-archive/crm-repo/docs/phase-a/work-log/final-review/messaging-phone.md` | [marketing.md](crm/modules/marketing.md), [telephony.md](crm/modules/telephony.md), [BACKLOG.md](crm/BACKLOG.md) |
| `docs/phase-a/work-log/final-review/telephony-review.md` | `docs-archive/crm-repo/docs/phase-a/work-log/final-review/telephony-review.md` | [telephony.md](crm/modules/telephony.md), [BACKLOG.md](crm/BACKLOG.md) |
| `docs/phase-a/work-log/final-review/data-automations.md` | `docs-archive/crm-repo/docs/phase-a/work-log/final-review/data-automations.md` | [automations.md](crm/modules/automations.md), [BACKLOG.md](crm/BACKLOG.md) |
| `docs/phase-a/work-log/final-review/ui-prefill-history.md` | `docs-archive/crm-repo/docs/phase-a/work-log/final-review/ui-prefill-history.md` | [ui-design-system.md](crm/modules/ui-design-system.md), [BACKLOG.md](crm/BACKLOG.md) |
| `docs/phase-a/work-log/final-review/security.md` | `docs-archive/crm-repo/docs/phase-a/work-log/final-review/security.md` | [security-secrets.md](crm/modules/security-secrets.md), [BACKLOG.md](crm/BACKLOG.md) |
| `docs/phase-a/work-log/reports/FIX-C-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/FIX-C-report.md` | [BACKLOG.md](crm/BACKLOG.md) |
| `docs/phase-a/work-log/reports/T17-carries-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/T17-carries-report.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/phase-a/work-log/reports/A4-9-11-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A4-9-11-report.md` | [marketing.md](crm/modules/marketing.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/phase-a/work-log/reports/T13-ui-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/T13-ui-report.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/phase-a/work-log/reports/A7-13-15-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A7-13-15-report.md` | [core-records.md](crm/modules/core-records.md) |
| `docs/phase-a/work-log/reports/A5-1-2-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A5-1-2-report.md` | [data-import-export.md](crm/modules/data-import-export.md), [platform-admin.md](crm/modules/platform-admin.md) |
| `docs/phase-a/work-log/reports/A4-3-4-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A4-3-4-report.md` | [marketing.md](crm/modules/marketing.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/phase-a/work-log/reports/T15-ui-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/T15-ui-report.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/phase-a/work-log/reports/T5-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/T5-report.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/phase-a/work-log/reports/A8-4-5-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A8-4-5-report.md` | [core-records.md](crm/modules/core-records.md), [integrations-api.md](crm/modules/integrations-api.md) |
| `docs/phase-a/work-log/reports/A5-6-7-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A5-6-7-report.md` | [data-import-export.md](crm/modules/data-import-export.md), [platform-admin.md](crm/modules/platform-admin.md) |
| `docs/phase-a/work-log/reports/T18-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/T18-report.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/phase-a/work-log/reports/A1-13-A6-3b-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A1-13-A6-3b-report.md` | [access-permissions.md](crm/modules/access-permissions.md) |
| `docs/phase-a/work-log/reports/A5-11-14-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A5-11-14-report.md` | [data-import-export.md](crm/modules/data-import-export.md), [platform-admin.md](crm/modules/platform-admin.md) |
| `docs/phase-a/work-log/reports/T12-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/T12-report.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/phase-a/work-log/reports/FIX-B-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/FIX-B-report.md` | [BACKLOG.md](crm/BACKLOG.md) |
| `docs/phase-a/work-log/reports/T6-7-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/T6-7-report.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/phase-a/work-log/reports/A7-10-11-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A7-10-11-report.md` | [core-records.md](crm/modules/core-records.md) |
| `docs/phase-a/work-log/reports/T1-2-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/T1-2-report.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/phase-a/work-log/reports/A7-3-5-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A7-3-5-report.md` | [core-records.md](crm/modules/core-records.md) |
| `docs/phase-a/work-log/reports/A5-8-10-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A5-8-10-report.md` | [data-import-export.md](crm/modules/data-import-export.md), [platform-admin.md](crm/modules/platform-admin.md) |
| `docs/phase-a/work-log/reports/FIX-open-bugs-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/FIX-open-bugs-report.md` | [BACKLOG.md](crm/BACKLOG.md) |
| `docs/phase-a/work-log/reports/T14-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/T14-report.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/phase-a/work-log/reports/A7-1-9-12-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A7-1-9-12-report.md` | [core-records.md](crm/modules/core-records.md) |
| `docs/phase-a/work-log/reports/FIX-D-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/FIX-D-report.md` | [BACKLOG.md](crm/BACKLOG.md) |
| `docs/phase-a/work-log/reports/cleanup-guide2-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/cleanup-guide2-report.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/phase-a/work-log/reports/A4-8-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A4-8-report.md` | [marketing.md](crm/modules/marketing.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/phase-a/work-log/reports/A7-2-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A7-2-report.md` | [core-records.md](crm/modules/core-records.md) |
| `docs/phase-a/work-log/reports/T8-9-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/T8-9-report.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/phase-a/work-log/reports/A7-6-8-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A7-6-8-report.md` | [core-records.md](crm/modules/core-records.md) |
| `docs/phase-a/work-log/reports/A5-3-5-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A5-3-5-report.md` | [data-import-export.md](crm/modules/data-import-export.md), [platform-admin.md](crm/modules/platform-admin.md) |
| `docs/phase-a/work-log/reports/FIX-A-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/FIX-A-report.md` | [BACKLOG.md](crm/BACKLOG.md) |
| `docs/phase-a/work-log/reports/FIX-cases-points-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/FIX-cases-points-report.md` | [service-desk.md](crm/modules/service-desk.md), [rewards.md](crm/modules/rewards.md) |
| `docs/phase-a/work-log/reports/T11-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/T11-report.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/phase-a/work-log/reports/FIX-worker-pdf-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/FIX-worker-pdf-report.md` | [reports-analytics.md](crm/modules/reports-analytics.md) |
| `docs/phase-a/work-log/reports/A8-12-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A8-12-report.md` | [core-records.md](crm/modules/core-records.md), [integrations-api.md](crm/modules/integrations-api.md) |
| `docs/phase-a/work-log/reports/T17-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/T17-report.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/phase-a/work-log/reports/A8-7-10-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A8-7-10-report.md` | [core-records.md](crm/modules/core-records.md), [integrations-api.md](crm/modules/integrations-api.md) |
| `docs/phase-a/work-log/reports/A4-13-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A4-13-report.md` | [marketing.md](crm/modules/marketing.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/phase-a/work-log/reports/T3-4-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/T3-4-report.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/phase-a/work-log/reports/A8-6-11-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A8-6-11-report.md` | [core-records.md](crm/modules/core-records.md), [integrations-api.md](crm/modules/integrations-api.md) |
| `docs/phase-a/work-log/reports/A4-1-2-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A4-1-2-report.md` | [marketing.md](crm/modules/marketing.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/phase-a/work-log/reports/T10-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/T10-report.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/phase-a/work-log/reports/T13-T15-server-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/T13-T15-server-report.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/phase-a/work-log/reports/T16-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/T16-report.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/phase-a/work-log/reports/A4-5-6-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A4-5-6-report.md` | [marketing.md](crm/modules/marketing.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/phase-a/work-log/reports/FIX-telephony-minors-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/FIX-telephony-minors-report.md` | [telephony.md](crm/modules/telephony.md) |
| `docs/phase-a/work-log/reports/A4-7-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A4-7-report.md` | [marketing.md](crm/modules/marketing.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/phase-a/work-log/reports/A4-12-report.md` | `docs-archive/crm-repo/docs/phase-a/work-log/reports/A4-12-report.md` | [marketing.md](crm/modules/marketing.md), [communications-email.md](crm/modules/communications-email.md) |
| `docs/ui-review-2026-12-14/evidence.json` | `docs-archive/crm-repo/docs/ui-review-2026-12-14/evidence.json` | [ui-design-system.md](crm/modules/ui-design-system.md), [branding-domains.md](crm/modules/branding-domains.md) |
| `docs/ui-review-2026-12-14/source-inventory.json` | `docs-archive/crm-repo/docs/ui-review-2026-12-14/source-inventory.json` | [ui-design-system.md](crm/modules/ui-design-system.md), [branding-domains.md](crm/modules/branding-domains.md) |
| `docs/ui-review-2026-12-14/workspace-profile-390.png` | `docs-archive/crm-repo/docs/ui-review-2026-12-14/workspace-profile-390.png` | [ui-design-system.md](crm/modules/ui-design-system.md), [branding-domains.md](crm/modules/branding-domains.md) |
| `docs/ui-review-2026-12-14/workspace-profile-320-overflow.png` | `docs-archive/crm-repo/docs/ui-review-2026-12-14/workspace-profile-320-overflow.png` | [ui-design-system.md](crm/modules/ui-design-system.md), [branding-domains.md](crm/modules/branding-domains.md) |
| `docs/ui-review-2026-12-14/lead-form-320.png` | `docs-archive/crm-repo/docs/ui-review-2026-12-14/lead-form-320.png` | [ui-design-system.md](crm/modules/ui-design-system.md), [branding-domains.md](crm/modules/branding-domains.md) |
| `docs/ui-review-2026-12-14/leads-320.png` | `docs-archive/crm-repo/docs/ui-review-2026-12-14/leads-320.png` | [ui-design-system.md](crm/modules/ui-design-system.md), [branding-domains.md](crm/modules/branding-domains.md) |
| `docs/ui-review-2026-12-14/login-320.png` | `docs-archive/crm-repo/docs/ui-review-2026-12-14/login-320.png` | [ui-design-system.md](crm/modules/ui-design-system.md), [branding-domains.md](crm/modules/branding-domains.md) |
| `docs/ui-review-2026-12-14/opportunities-1280.png` | `docs-archive/crm-repo/docs/ui-review-2026-12-14/opportunities-1280.png` | [ui-design-system.md](crm/modules/ui-design-system.md), [branding-domains.md](crm/modules/branding-domains.md) |

### crm repo root files and folders (116 files)

| Old path | Archive path | Covered by |
|---|---|---|
| `00_ROADMAP.md` | `docs-archive/crm-repo/root/00_ROADMAP.md` | [CRM.md](crm/CRM.md) |
| `01_SCHEMA_EXPORT_INSTRUCTIONS.md` | `docs-archive/crm-repo/root/01_SCHEMA_EXPORT_INSTRUCTIONS.md` | [CRM.md](crm/CRM.md) |
| `02_GAMIFICATION_PAYOUTS_PRD.md` | `docs-archive/crm-repo/root/02_GAMIFICATION_PAYOUTS_PRD.md` | [rewards.md](crm/modules/rewards.md) |
| `03_PHASE0_PROMPT.md` | `docs-archive/crm-repo/root/03_PHASE0_PROMPT.md` | [CRM.md](crm/CRM.md) |
| `04_PHASE1_GAMIFICATION_PAYOUTS_PROMPT.md` | `docs-archive/crm-repo/root/04_PHASE1_GAMIFICATION_PAYOUTS_PROMPT.md` | [rewards.md](crm/modules/rewards.md) |
| `05_DESIGN_SYSTEM_PRD.md` | `docs-archive/crm-repo/root/05_DESIGN_SYSTEM_PRD.md` | [ui-design-system.md](crm/modules/ui-design-system.md) |
| `06_DESIGN_SYSTEM_HANDOFF.md` | `docs-archive/crm-repo/root/06_DESIGN_SYSTEM_HANDOFF.md` | [ui-design-system.md](crm/modules/ui-design-system.md) |
| `07_REPORTING_DASHBOARDS_PRD.md` | `docs-archive/crm-repo/root/07_REPORTING_DASHBOARDS_PRD.md` | [reports-analytics.md](crm/modules/reports-analytics.md) |
| `08_VPS_MIGRATION_PLAN.md` | `docs-archive/crm-repo/root/08_VPS_MIGRATION_PLAN.md` | [OPERATIONS.md](ops/OPERATIONS.md), [CRM.md](crm/CRM.md) |
| `09_DIRECT_POSTGRES_VPS_MIGRATION_PLAN.md` | `docs-archive/crm-repo/root/09_DIRECT_POSTGRES_VPS_MIGRATION_PLAN.md` | [OPERATIONS.md](ops/OPERATIONS.md), [CRM.md](crm/CRM.md) |
| `10_DIRECT_POSTGRES_VPS_RUNBOOK.md` | `docs-archive/crm-repo/root/10_DIRECT_POSTGRES_VPS_RUNBOOK.md` | [OPERATIONS.md](ops/OPERATIONS.md), [CRM.md](crm/CRM.md) |
| `11_PRE_VPS_FULL_CHECK.md` | `docs-archive/crm-repo/root/11_PRE_VPS_FULL_CHECK.md` | [OPERATIONS.md](ops/OPERATIONS.md), [CRM.md](crm/CRM.md) |
| `12_UNNATIVIDYA_WEBSITE_IMPLEMENTATION_PLAN.md` | `docs-archive/crm-repo/root/12_UNNATIVIDYA_WEBSITE_IMPLEMENTATION_PLAN.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `13_UNNATIVIDYA_SEO_MARKETING_RUNBOOK.md` | `docs-archive/crm-repo/root/13_UNNATIVIDYA_SEO_MARKETING_RUNBOOK.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `14_UNNATIVIDYA_ASSET_CHECKLIST.md` | `docs-archive/crm-repo/root/14_UNNATIVIDYA_ASSET_CHECKLIST.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `15_UNNATIVIDYA_FULL_AUDIT_REPORT.md` | `docs-archive/crm-repo/root/15_UNNATIVIDYA_FULL_AUDIT_REPORT.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `16_UNNATIVIDYA_UI_AUDIT_FOLLOWUP.md` | `docs-archive/crm-repo/root/16_UNNATIVIDYA_UI_AUDIT_FOLLOWUP.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `17_UNNATIVIDYA_VPS_LAUNCH_GUIDE.md` | `docs-archive/crm-repo/root/17_UNNATIVIDYA_VPS_LAUNCH_GUIDE.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `18_UNNATIVIDYA_SEO_MARKETING_SETUP_GUIDE.md` | `docs-archive/crm-repo/root/18_UNNATIVIDYA_SEO_MARKETING_SETUP_GUIDE.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `19_ENV_FILES_REFERENCE.md` | `docs-archive/crm-repo/root/19_ENV_FILES_REFERENCE.md` | [OPERATIONS.md](ops/OPERATIONS.md) |
| `20_UNNATIVIDYA_CONTENT_SEO_MASTER_PLAN.md` | `docs-archive/crm-repo/root/20_UNNATIVIDYA_CONTENT_SEO_MASTER_PLAN.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `21_UNNATIVIDYA_NEW_ASSETS_CHECKLIST.md` | `docs-archive/crm-repo/root/21_UNNATIVIDYA_NEW_ASSETS_CHECKLIST.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `22_UNNATIVIDYA_PLATFORM_ENHANCEMENTS_PLAN.md` | `docs-archive/crm-repo/root/22_UNNATIVIDYA_PLATFORM_ENHANCEMENTS_PLAN.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `23_UNNATIVIDYA_DESIGN_SEO_ENHANCEMENT_PLAN.md` | `docs-archive/crm-repo/root/23_UNNATIVIDYA_DESIGN_SEO_ENHANCEMENT_PLAN.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `24_UNNATIVIDYA_DESIGN_REFRESH_ASSETS_CHECKLIST.md` | `docs-archive/crm-repo/root/24_UNNATIVIDYA_DESIGN_REFRESH_ASSETS_CHECKLIST.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `25_AUDIT_REMEDIATION_PLAN.md` | `docs-archive/crm-repo/root/25_AUDIT_REMEDIATION_PLAN.md` | [security-secrets.md](crm/modules/security-secrets.md), [BACKLOG.md](crm/BACKLOG.md) |
| `26_UI_REVIEW_AND_REMEDIATION_PLAN.md` | `docs-archive/crm-repo/root/26_UI_REVIEW_AND_REMEDIATION_PLAN.md` | [ui-design-system.md](crm/modules/ui-design-system.md) |
| `27_UI_DESIGN_STANDARD.md` | `docs-archive/crm-repo/root/27_UI_DESIGN_STANDARD.md` | [ui-design-system.md](crm/modules/ui-design-system.md) |
| `28_UI_IMPLEMENTATION_PROGRESS.md` | `docs-archive/crm-repo/root/28_UI_IMPLEMENTATION_PROGRESS.md` | [ui-design-system.md](crm/modules/ui-design-system.md) |
| `29_AI_ASSISTANT_VERIFICATION.md` | `docs-archive/crm-repo/root/29_AI_ASSISTANT_VERIFICATION.md` | [ai-ml.md](crm/modules/ai-ml.md) |
| `30_APPLICATIONS_PHASE_ONE.md` | `docs-archive/crm-repo/root/30_APPLICATIONS_PHASE_ONE.md` | [applications-catalog.md](crm/modules/applications-catalog.md) |
| `31_APPLICATION_WORKFLOW_PHASE_TWO.md` | `docs-archive/crm-repo/root/31_APPLICATION_WORKFLOW_PHASE_TWO.md` | [applications-catalog.md](crm/modules/applications-catalog.md) |
| `32_APPLICATION_DOCUMENTS_PHASE_THREE.md` | `docs-archive/crm-repo/root/32_APPLICATION_DOCUMENTS_PHASE_THREE.md` | [applications-catalog.md](crm/modules/applications-catalog.md) |
| `33_APPLICATION_DOCUMENT_REMINDERS.md` | `docs-archive/crm-repo/root/33_APPLICATION_DOCUMENT_REMINDERS.md` | [applications-catalog.md](crm/modules/applications-catalog.md) |
| `34_APPLICATION_ELIGIBILITY_PHASE_FIVE.md` | `docs-archive/crm-repo/root/34_APPLICATION_ELIGIBILITY_PHASE_FIVE.md` | [applications-catalog.md](crm/modules/applications-catalog.md) |
| `35_APPLICATION_ELIGIBILITY_STAGE_GATES.md` | `docs-archive/crm-repo/root/35_APPLICATION_ELIGIBILITY_STAGE_GATES.md` | [applications-catalog.md](crm/modules/applications-catalog.md) |
| `LEADSQUARED_GAP_CHECKLIST.md` | `docs-archive/crm-repo/root/LEADSQUARED_GAP_CHECKLIST.md` | [LEGACY_GAP_CHECKLIST_OPEN.md](crm/LEGACY_GAP_CHECKLIST_OPEN.md) |
| `SCHEMA.md` | `docs-archive/crm-repo/root/SCHEMA.md` | [CRM.md](crm/CRM.md) |
| `crm-audit-bundle/CRM_COMPREHENSIVE_AUDIT.md` | `docs-archive/crm-repo/root/crm-audit-bundle/CRM_COMPREHENSIVE_AUDIT.md` | [security-secrets.md](crm/modules/security-secrets.md), [CRM.md](crm/CRM.md) |
| `crm-audit-bundle/audit-reproduction.test.ts` | `docs-archive/crm-repo/root/crm-audit-bundle/audit-reproduction.test.ts` | [security-secrets.md](crm/modules/security-secrets.md), [CRM.md](crm/CRM.md) |
| `crm-audit-bundle/VALIDATION_RESULTS.md` | `docs-archive/crm-repo/root/crm-audit-bundle/VALIDATION_RESULTS.md` | [security-secrets.md](crm/modules/security-secrets.md), [CRM.md](crm/CRM.md) |
| `crm-audit-bundle/README.md` | `docs-archive/crm-repo/root/crm-audit-bundle/README.md` | [security-secrets.md](crm/modules/security-secrets.md), [CRM.md](crm/CRM.md) |
| `crm-audit-bundle/ROUTE_AUDIT_INVENTORY.csv` | `docs-archive/crm-repo/root/crm-audit-bundle/ROUTE_AUDIT_INVENTORY.csv` | [security-secrets.md](crm/modules/security-secrets.md), [CRM.md](crm/CRM.md) |
| `crm-audit-bundle/CLAUDE_CODE_CODEX_HANDOFF.md` | `docs-archive/crm-repo/root/crm-audit-bundle/CLAUDE_CODE_CODEX_HANDOFF.md` | [security-secrets.md](crm/modules/security-secrets.md), [CRM.md](crm/CRM.md) |
| `crm-audit-bundle/SOURCE_EVIDENCE.md` | `docs-archive/crm-repo/root/crm-audit-bundle/SOURCE_EVIDENCE.md` | [security-secrets.md](crm/modules/security-secrets.md), [CRM.md](crm/CRM.md) |
| `crm-audit-bundle/CHECKLIST_TRACE.csv` | `docs-archive/crm-repo/root/crm-audit-bundle/CHECKLIST_TRACE.csv` | [security-secrets.md](crm/modules/security-secrets.md), [CRM.md](crm/CRM.md) |
| `crm-audit-bundle-new/CRM_COMPREHENSIVE_AUDIT.md` | `docs-archive/crm-repo/root/crm-audit-bundle-new/CRM_COMPREHENSIVE_AUDIT.md` | [security-secrets.md](crm/modules/security-secrets.md), [CRM.md](crm/CRM.md) |
| `crm-audit-bundle-new/audit-reproduction.test.ts` | `docs-archive/crm-repo/root/crm-audit-bundle-new/audit-reproduction.test.ts` | [security-secrets.md](crm/modules/security-secrets.md), [CRM.md](crm/CRM.md) |
| `crm-audit-bundle-new/VALIDATION_RESULTS.md` | `docs-archive/crm-repo/root/crm-audit-bundle-new/VALIDATION_RESULTS.md` | [security-secrets.md](crm/modules/security-secrets.md), [CRM.md](crm/CRM.md) |
| `crm-audit-bundle-new/README.md` | `docs-archive/crm-repo/root/crm-audit-bundle-new/README.md` | [security-secrets.md](crm/modules/security-secrets.md), [CRM.md](crm/CRM.md) |
| `crm-audit-bundle-new/ROUTE_AUDIT_INVENTORY.csv` | `docs-archive/crm-repo/root/crm-audit-bundle-new/ROUTE_AUDIT_INVENTORY.csv` | [security-secrets.md](crm/modules/security-secrets.md), [CRM.md](crm/CRM.md) |
| `crm-audit-bundle-new/CAPACITY_REQUIREMENTS.md` | `docs-archive/crm-repo/root/crm-audit-bundle-new/CAPACITY_REQUIREMENTS.md` | [CRM.md](crm/CRM.md), [reports-analytics.md](crm/modules/reports-analytics.md) |
| `crm-audit-bundle-new/CLAUDE_CODE_CODEX_HANDOFF.md` | `docs-archive/crm-repo/root/crm-audit-bundle-new/CLAUDE_CODE_CODEX_HANDOFF.md` | [security-secrets.md](crm/modules/security-secrets.md), [CRM.md](crm/CRM.md) |
| `crm-audit-bundle-new/SOURCE_EVIDENCE.md` | `docs-archive/crm-repo/root/crm-audit-bundle-new/SOURCE_EVIDENCE.md` | [security-secrets.md](crm/modules/security-secrets.md), [CRM.md](crm/CRM.md) |
| `crm-audit-bundle-new/CHECKLIST_TRACE.csv` | `docs-archive/crm-repo/root/crm-audit-bundle-new/CHECKLIST_TRACE.csv` | [security-secrets.md](crm/modules/security-secrets.md), [CRM.md](crm/CRM.md) |
| `handoff_v2/GAP_ANALYSIS.md` | `docs-archive/crm-repo/root/handoff_v2/GAP_ANALYSIS.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/PROMPT.md` | `docs-archive/crm-repo/root/handoff_v2/PROMPT.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/README.md` | `docs-archive/crm-repo/root/handoff_v2/README.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/PAGE_SPECS.md` | `docs-archive/crm-repo/root/handoff_v2/PAGE_SPECS.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/google_seo.md` | `docs-archive/crm-repo/root/handoff_v2/google_seo.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/Admin.dc.html` | `docs-archive/crm-repo/root/handoff_v2/designs/Admin.dc.html` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/uv-data.js` | `docs-archive/crm-repo/root/handoff_v2/designs/uv-data.js` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/SiteFooter.dc.html` | `docs-archive/crm-repo/root/handoff_v2/designs/SiteFooter.dc.html` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/HowWeVerify.dc.html` | `docs-archive/crm-repo/root/handoff_v2/designs/HowWeVerify.dc.html` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/Universities.dc.html` | `docs-archive/crm-repo/root/handoff_v2/designs/Universities.dc.html` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/Course.dc.html` | `docs-archive/crm-repo/root/handoff_v2/designs/Course.dc.html` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/Index.dc.html` | `docs-archive/crm-repo/root/handoff_v2/designs/Index.dc.html` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/LeadWizard.dc.html` | `docs-archive/crm-repo/root/handoff_v2/designs/LeadWizard.dc.html` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/Recommender.dc.html` | `docs-archive/crm-repo/root/handoff_v2/designs/Recommender.dc.html` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/Specializations.dc.html` | `docs-archive/crm-repo/root/handoff_v2/designs/Specializations.dc.html` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/Courses.dc.html` | `docs-archive/crm-repo/root/handoff_v2/designs/Courses.dc.html` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/Lead.dc.html` | `docs-archive/crm-repo/root/handoff_v2/designs/Lead.dc.html` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/Shortlist.dc.html` | `docs-archive/crm-repo/root/handoff_v2/designs/Shortlist.dc.html` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/support.js` | `docs-archive/crm-repo/root/handoff_v2/designs/support.js` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/Compare.dc.html` | `docs-archive/crm-repo/root/handoff_v2/designs/Compare.dc.html` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/Legal.dc.html` | `docs-archive/crm-repo/root/handoff_v2/designs/Legal.dc.html` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/Mobile.dc.html` | `docs-archive/crm-repo/root/handoff_v2/designs/Mobile.dc.html` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/University.dc.html` | `docs-archive/crm-repo/root/handoff_v2/designs/University.dc.html` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/Blog.dc.html` | `docs-archive/crm-repo/root/handoff_v2/designs/Blog.dc.html` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/SiteHeader.dc.html` | `docs-archive/crm-repo/root/handoff_v2/designs/SiteHeader.dc.html` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/EmiCalculator.dc.html` | `docs-archive/crm-repo/root/handoff_v2/designs/EmiCalculator.dc.html` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/Article.dc.html` | `docs-archive/crm-repo/root/handoff_v2/designs/Article.dc.html` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/Home.dc.html` | `docs-archive/crm-repo/root/handoff_v2/designs/Home.dc.html` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/Guides.dc.html` | `docs-archive/crm-repo/root/handoff_v2/designs/Guides.dc.html` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/logo-violet.svg` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/logo-violet.svg` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/certificate-mba-muj.webp` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/certificate-mba-muj.webp` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/moment-2.webp` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/moment-2.webp` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/moment-3.webp` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/moment-3.webp` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/hero-recommender.webp` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/hero-recommender.webp` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/ap-ugc.svg` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/ap-ugc.svg` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/amity-campus.webp` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/amity-campus.webp` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/ap-aiu.svg` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/ap-aiu.svg` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/blog-bca.webp` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/blog-bca.webp` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/ap-aicte.svg` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/ap-aicte.svg` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/blog-documents.webp` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/blog-documents.webp` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/muj-campus.webp` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/muj-campus.webp` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/logo-gradient.svg` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/logo-gradient.svg` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/blog-wes.webp` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/blog-wes.webp` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/partner-1.svg` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/partner-1.svg` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/blog-govt-jobs.webp` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/blog-govt-jobs.webp` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/partner-3.svg` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/partner-3.svg` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/partner-2.svg` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/partner-2.svg` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/partner-6.svg` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/partner-6.svg` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/partner-5.svg` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/partner-5.svg` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/partner-4.svg` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/partner-4.svg` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/smu-logo.svg` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/smu-logo.svg` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/ap-wes.svg` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/ap-wes.svg` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/blog-best-mba.webp` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/blog-best-mba.webp` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/hero-student.webp` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/hero-student.webp` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/smu-campus.webp` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/smu-campus.webp` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/ap-naac.svg` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/ap-naac.svg` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/moment-1.webp` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/moment-1.webp` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/amity-logo.svg` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/amity-logo.svg` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/muj-logo.svg` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/muj-logo.svg` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/blog-mca-mba.webp` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/blog-mca-mba.webp` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `handoff_v2/designs/assets/logo-white.svg` | `docs-archive/crm-repo/root/handoff_v2/designs/assets/logo-white.svg` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |

### `apps/unnatividya/docs/` (63 files)

| Old path | Archive path | Covered by |
|---|---|---|
| `apps/unnatividya/docs/FEE_RECHECK_2026-10-12.json` | `docs-archive/crm-repo/apps-unnatividya-docs/FEE_RECHECK_2026-10-12.json` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/NIRF_UNIVERSITY_RANKINGS_2025.md` | `docs-archive/crm-repo/apps-unnatividya-docs/NIRF_UNIVERSITY_RANKINGS_2025.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/COURSE_FEE_EVIDENCE_2026-09-30.json` | `docs-archive/crm-repo/apps-unnatividya-docs/COURSE_FEE_EVIDENCE_2026-09-30.json` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/FEE_RECHECK_2026-10-12.md` | `docs-archive/crm-repo/apps-unnatividya-docs/FEE_RECHECK_2026-10-12.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/FACTS_CMS_TOOLS_PLAN_2026-11.md` | `docs-archive/crm-repo/apps-unnatividya-docs/FACTS_CMS_TOOLS_PLAN_2026-11.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/WAVE_5_PLAN_2026-10.md` | `docs-archive/crm-repo/apps-unnatividya-docs/WAVE_5_PLAN_2026-10.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/AMITY_CATEGORY_FEES_2026-10-03.json` | `docs-archive/crm-repo/apps-unnatividya-docs/AMITY_CATEGORY_FEES_2026-10-03.json` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/WEEKLY_SOURCE_CHECKS_2026-10-09.md` | `docs-archive/crm-repo/apps-unnatividya-docs/WEEKLY_SOURCE_CHECKS_2026-10-09.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/IMPLEMENTATION_PROGRESS.md` | `docs-archive/crm-repo/apps-unnatividya-docs/IMPLEMENTATION_PROGRESS.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/CMS_PUBLISHING_DEPLOYMENT.md` | `docs-archive/crm-repo/apps-unnatividya-docs/CMS_PUBLISHING_DEPLOYMENT.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/MBA_PROGRAM_DETAILS_EVIDENCE.md` | `docs-archive/crm-repo/apps-unnatividya-docs/MBA_PROGRAM_DETAILS_EVIDENCE.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/CURRENT_STATUS_AND_RELEASE_PLAN.md` | `docs-archive/crm-repo/apps-unnatividya-docs/CURRENT_STATUS_AND_RELEASE_PLAN.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/ELIGIBILITY_CHECKER_PILOT_2026-10-09.md` | `docs-archive/crm-repo/apps-unnatividya-docs/ELIGIBILITY_CHECKER_PILOT_2026-10-09.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/WAVE_4_PLAN_2026-10.md` | `docs-archive/crm-repo/apps-unnatividya-docs/WAVE_4_PLAN_2026-10.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/MUJ_CATEGORY_FEES_2026-10-03.md` | `docs-archive/crm-repo/apps-unnatividya-docs/MUJ_CATEGORY_FEES_2026-10-03.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/CATALOG_CORRECTION_PROPOSALS_2026-09-30.json` | `docs-archive/crm-repo/apps-unnatividya-docs/CATALOG_CORRECTION_PROPOSALS_2026-09-30.json` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/UGC_DEB_RECOGNITION_2026-27_2026-10-05.md` | `docs-archive/crm-repo/apps-unnatividya-docs/UGC_DEB_RECOGNITION_2026-27_2026-10-05.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/FACTS_RECHECK_2026-11-30.md` | `docs-archive/crm-repo/apps-unnatividya-docs/FACTS_RECHECK_2026-11-30.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/NEXT_PHASE_PLAN_2026-10.md` | `docs-archive/crm-repo/apps-unnatividya-docs/NEXT_PHASE_PLAN_2026-10.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/CLAIMS_REGISTER.md` | `docs-archive/crm-repo/apps-unnatividya-docs/CLAIMS_REGISTER.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/DESIGN_AND_CONTENT_STANDARD.md` | `docs-archive/crm-repo/apps-unnatividya-docs/DESIGN_AND_CONTENT_STANDARD.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/CONTENT_VERIFICATION_FOLLOWUP_2026-10-03.json` | `docs-archive/crm-repo/apps-unnatividya-docs/CONTENT_VERIFICATION_FOLLOWUP_2026-10-03.json` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/MUJ_CATEGORY_FEES_2026-10-03.json` | `docs-archive/crm-repo/apps-unnatividya-docs/MUJ_CATEGORY_FEES_2026-10-03.json` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/UI_REDESIGN_PLAN_2026-10.md` | `docs-archive/crm-repo/apps-unnatividya-docs/UI_REDESIGN_PLAN_2026-10.md` | [ui-design-system.md](crm/modules/ui-design-system.md) |
| `apps/unnatividya/docs/COURSE_CONTENT_EVIDENCE_2026-09-30.json` | `docs-archive/crm-repo/apps-unnatividya-docs/COURSE_CONTENT_EVIDENCE_2026-09-30.json` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/WEBSITE_IMPROVEMENT_MASTER_PLAN.md` | `docs-archive/crm-repo/apps-unnatividya-docs/WEBSITE_IMPROVEMENT_MASTER_PLAN.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/source-verification-register.json` | `docs-archive/crm-repo/apps-unnatividya-docs/source-verification-register.json` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/OFFICIAL_COURSE_REVIEW_2026-09-30.md` | `docs-archive/crm-repo/apps-unnatividya-docs/OFFICIAL_COURSE_REVIEW_2026-09-30.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/SMU_CATEGORY_FEES_2026-10-03.md` | `docs-archive/crm-repo/apps-unnatividya-docs/SMU_CATEGORY_FEES_2026-10-03.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/AMITY_CATEGORY_FEES_2026-10-03.md` | `docs-archive/crm-repo/apps-unnatividya-docs/AMITY_CATEGORY_FEES_2026-10-03.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/CONTENT_VERIFICATION_FOLLOWUP_2026-10-03.md` | `docs-archive/crm-repo/apps-unnatividya-docs/CONTENT_VERIFICATION_FOLLOWUP_2026-10-03.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/SMU_CATEGORY_FEES_2026-10-03.json` | `docs-archive/crm-repo/apps-unnatividya-docs/SMU_CATEGORY_FEES_2026-10-03.json` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/PREPARED_CURRICULUM_DRAFTS.md` | `docs-archive/crm-repo/apps-unnatividya-docs/PREPARED_CURRICULUM_DRAFTS.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/PREPARED_ELIGIBILITY_CORRECTIONS.md` | `docs-archive/crm-repo/apps-unnatividya-docs/PREPARED_ELIGIBILITY_CORRECTIONS.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/AMITY_RENDERED_ELIGIBILITY_REVIEW_2026-09-30.json` | `docs-archive/crm-repo/apps-unnatividya-docs/AMITY_RENDERED_ELIGIBILITY_REVIEW_2026-09-30.json` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/UGC_DEB_RECOGNITION_2026-27_2026-10-05.json` | `docs-archive/crm-repo/apps-unnatividya-docs/UGC_DEB_RECOGNITION_2026-27_2026-10-05.json` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/CONTENT_AND_UI_EXPANSION_PLAN.md` | `docs-archive/crm-repo/apps-unnatividya-docs/CONTENT_AND_UI_EXPANSION_PLAN.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/COURSE_CONTENT_REVIEW_2026-09-30.md` | `docs-archive/crm-repo/apps-unnatividya-docs/COURSE_CONTENT_REVIEW_2026-09-30.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/ASSET_REQUIREMENTS_AND_PROMPTS.md` | `docs-archive/crm-repo/apps-unnatividya-docs/ASSET_REQUIREMENTS_AND_PROMPTS.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/audit-2026-09-29/detail.json` | `docs-archive/crm-repo/apps-unnatividya-docs/audit-2026-09-29/detail.json` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/audit-2026-09-29/home-mobile.png` | `docs-archive/crm-repo/apps-unnatividya-docs/audit-2026-09-29/home-mobile.png` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/audit-2026-09-29/flows.json` | `docs-archive/crm-repo/apps-unnatividya-docs/audit-2026-09-29/flows.json` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/audit-2026-09-29/results.json` | `docs-archive/crm-repo/apps-unnatividya-docs/audit-2026-09-29/results.json` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/audit-2026-09-29/README.md` | `docs-archive/crm-repo/apps-unnatividya-docs/audit-2026-09-29/README.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/audit-2026-09-29/counselling-mobile.png` | `docs-archive/crm-repo/apps-unnatividya-docs/audit-2026-09-29/counselling-mobile.png` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/ui-redesign-2026-10/A-shared-components-and-home.md` | `docs-archive/crm-repo/apps-unnatividya-docs/ui-redesign-2026-10/A-shared-components-and-home.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/ui-redesign-2026-10/0-constraints-checklist.md` | `docs-archive/crm-repo/apps-unnatividya-docs/ui-redesign-2026-10/0-constraints-checklist.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/ui-redesign-2026-10/E-current-codebase-inventory.md` | `docs-archive/crm-repo/apps-unnatividya-docs/ui-redesign-2026-10/E-current-codebase-inventory.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/ui-redesign-2026-10/B-courses-course-compare.md` | `docs-archive/crm-repo/apps-unnatividya-docs/ui-redesign-2026-10/B-courses-course-compare.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/ui-redesign-2026-10/IMPLEMENTATION_BRIEF.md` | `docs-archive/crm-repo/apps-unnatividya-docs/ui-redesign-2026-10/IMPLEMENTATION_BRIEF.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/ui-redesign-2026-10/C-universities-specializations-guides.md` | `docs-archive/crm-repo/apps-unnatividya-docs/ui-redesign-2026-10/C-universities-specializations-guides.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/ui-redesign-2026-10/D-tools-apply-company-pages.md` | `docs-archive/crm-repo/apps-unnatividya-docs/ui-redesign-2026-10/D-tools-apply-company-pages.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/review-2026-10-05/01-status-and-technical-health.md` | `docs-archive/crm-repo/apps-unnatividya-docs/review-2026-10-05/01-status-and-technical-health.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/review-2026-10-05/03-learner-tools.md` | `docs-archive/crm-repo/apps-unnatividya-docs/review-2026-10-05/03-learner-tools.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/review-2026-10-05/02-content-audit-and-plan.md` | `docs-archive/crm-repo/apps-unnatividya-docs/review-2026-10-05/02-content-audit-and-plan.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/review-2026-10-05/05-organic-marketing-and-growth.md` | `docs-archive/crm-repo/apps-unnatividya-docs/review-2026-10-05/05-organic-marketing-and-growth.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/review-2026-10-05/04-technical-seo-crawl.md` | `docs-archive/crm-repo/apps-unnatividya-docs/review-2026-10-05/04-technical-seo-crawl.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/content-batches/C3_ADMISSIONS_REVIEW_2026-10-13.md` | `docs-archive/crm-repo/apps-unnatividya-docs/content-batches/C3_ADMISSIONS_REVIEW_2026-10-13.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/content-batches/C1_RECOGNITION_REVIEW_2026-10-12.md` | `docs-archive/crm-repo/apps-unnatividya-docs/content-batches/C1_RECOGNITION_REVIEW_2026-10-12.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/content-batches/FOLLOW_UPS_REVIEW_2026-10-13.md` | `docs-archive/crm-repo/apps-unnatividya-docs/content-batches/FOLLOW_UPS_REVIEW_2026-10-13.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/content-batches/C5_ONLINE_MBA_REVIEW_2026-10-13.md` | `docs-archive/crm-repo/apps-unnatividya-docs/content-batches/C5_ONLINE_MBA_REVIEW_2026-10-13.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/content-batches/C2_COST_AND_FINANCING_REVIEW_2026-10-13.md` | `docs-archive/crm-repo/apps-unnatividya-docs/content-batches/C2_COST_AND_FINANCING_REVIEW_2026-10-13.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `apps/unnatividya/docs/content-batches/WAVE_5_CLUSTERS_REVIEW_2026-10-24.md` | `docs-archive/crm-repo/apps-unnatividya-docs/content-batches/WAVE_5_CLUSTERS_REVIEW_2026-10-24.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |

### Outer workspace (7 files)

| Old path | Archive path | Covered by |
|---|---|---|
| `/Users/arjunh/Documents/crm/UNNATIVIDYA_WEBSITE_IMPLEMENTATION_PLAN.md` | `docs-archive/outer-workspace/UNNATIVIDYA_WEBSITE_IMPLEMENTATION_PLAN.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |
| `/Users/arjunh/Documents/crm/DEPLOYMENT.md` | `docs-archive/outer-workspace/DEPLOYMENT.md` | [CRM.md](crm/CRM.md) |
| `/Users/arjunh/Documents/crm/README.md` | `docs-archive/outer-workspace/README.md` | [CRM.md](crm/CRM.md) |
| `/Users/arjunh/Documents/crm/.agent/workflows/dev-start.md` | `docs-archive/outer-workspace/.agent/workflows/dev-start.md` | [CRM.md](crm/CRM.md) |
| `/Users/arjunh/Documents/crm/.agent/workflows/prod-start.md` | `docs-archive/outer-workspace/.agent/workflows/prod-start.md` | [CRM.md](crm/CRM.md) |
| `/Users/arjunh/Documents/crm/__agent__/plan.json` | `docs-archive/outer-workspace/__agent__/plan.json` | [CRM.md](crm/CRM.md) |
| `/Users/arjunh/Documents/crm/static_site/README.md` | `docs-archive/outer-workspace/static_site/README.md` | [UNNATIVIDYA.md](unnatividya/UNNATIVIDYA.md) |

## Check

- Files moved (counted by the move script, each verified by size and SHA-256 after the move): **434**.
- Rows in the moved-file tables above: **434**.
- By source: crm repo `docs/` 248 (252 files before, minus the 4 kept runbooks), crm repo root 116 (38 root markdown files + `crm-audit-bundle` 8 + `crm-audit-bundle-new` 9 + `handoff_v2` 61), `apps/unnatividya/docs/` 63 (64 files before, minus `FACTS_RECHECK_2026-11-30.json`), outer workspace 7.
- Files in `docs-archive/` after the move: **434**.
- Result: every moved file has exactly one row.
