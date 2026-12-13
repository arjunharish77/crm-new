-- Who created and last changed an activity or note, and, when no person did, what did
-- (automation, web form, import, Plivo, email provider...). The shape is
-- src/lib/change-source.ts's ChangeSource. "updatedBy" is null for a system change.
alter table "Activity" add column if not exists "createdSource" jsonb;
alter table "Activity" add column if not exists "updatedBy" text references "User"(id) on delete set null;
alter table "Activity" add column if not exists "updatedSource" jsonb;
alter table "Note" add column if not exists "updatedBy" text references "User"(id) on delete set null;
alter table "Note" add column if not exists "updatedSource" jsonb;

-- Last modified by: the newest UPDATE audit row of activities edited in the app so far.
update "Activity" a
   set "updatedBy" = l."userId",
       "updatedSource" = case when jsonb_typeof(l.metadata->'source') = 'object' then l.metadata->'source' end
  from (select distinct on ("tenantId", "entityId") "tenantId", "entityId", "userId", metadata
          from "AuditLog"
         where "entityType" = 'ACTIVITY' and action = 'UPDATE'
         order by "tenantId", "entityId", "createdAt" desc) l
 where l."tenantId" = a."tenantId" and l."entityId" = a.id and a."updatedBy" is null;

-- What created the CRM's own activities: campaign messages and dialled calls. Automation and
-- journey messages can't be told apart afterwards ("sourceId" is the record, not the
-- automation), so they keep showing the person they ran under until they are sent again.
update "Activity" a
   set "createdSource" = jsonb_build_object('kind', 'CAMPAIGN', 'id', o."sourceId", 'label', c.name)
  from "CommunicationOutbox" o
  left join "MarketingCampaign" c on c.id = o."sourceId" and c."tenantId" = o."tenantId"
 where o."activityId" = a.id and o."tenantId" = a."tenantId" and o."sourceType" = 'MARKETING_CAMPAIGN'
   and a."createdSource" is null;

update "Activity" a
   set "createdSource" = jsonb_build_object('kind', 'TELEPHONY', 'label', initcap(t.provider) || ' (call)', 'callId', t."callId")
  from "TelephonyCallLog" t
 where t."activityId"::text = a.id and t."tenantId"::text = a."tenantId" and t.provider <> 'manual'
   and a."createdSource" is null;
