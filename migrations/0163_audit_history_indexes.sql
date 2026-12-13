-- The History tab pages a record's audit rows newest first by ("createdAt", id); the Activity
-- tab finds deleted activities and notes (tombstones) by the record they belonged to. DELETE
-- rows are rare, so the partial indexes stay small.
create index if not exists "AuditLog_entity_history_idx"
  on "AuditLog" ("tenantId", "entityType", "entityId", "createdAt" desc, id desc);
create index if not exists "AuditLog_activity_tombstone_lead_idx"
  on "AuditLog" ("tenantId", (before->>'leadId'), "createdAt" desc)
  where action = 'DELETE' and "entityType" = 'ACTIVITY';
create index if not exists "AuditLog_activity_tombstone_opportunity_idx"
  on "AuditLog" ("tenantId", (before->>'opportunityId'), "createdAt" desc)
  where action = 'DELETE' and "entityType" = 'ACTIVITY';
create index if not exists "AuditLog_note_tombstone_idx"
  on "AuditLog" ("tenantId", (before->>'entityType'), (before->>'entityId'), "createdAt" desc)
  where action = 'DELETE' and "entityType" = 'NOTE';
