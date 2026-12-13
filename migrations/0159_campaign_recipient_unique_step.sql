-- A campaign recipient row per (campaign, record, step), enforced, so a launch that is retried or
-- continued after a restart can never queue the same person/step twice. The step used to live
-- only in metadata.stepOrder.
alter table "MarketingCampaignRecipient" add column if not exists "stepOrder" integer;
update "MarketingCampaignRecipient"
   set "stepOrder" = case when metadata->>'stepOrder' ~ '^[0-9]{1,9}$' then (metadata->>'stepOrder')::int else 1 end
 where "stepOrder" is null;
alter table "MarketingCampaignRecipient" alter column "stepOrder" set default 1;
alter table "MarketingCampaignRecipient" alter column "stepOrder" set not null;

-- Duplicates left by interrupted launches: keep the earliest row for each (campaign, record,
-- step). A duplicate's message that is still waiting to go out is stopped (SUPPRESSED with a
-- reason) so the person doesn't get it twice; messages already sent stay in the history.
with ranked as (
  select id, "outboxId",
         row_number() over (partition by "campaignId", "entityType", "entityId", "stepOrder" order by "createdAt" asc, id asc) as rn
  from "MarketingCampaignRecipient"
), dupes as (
  select id, "outboxId" from ranked where rn > 1
), stopped as (
  update "CommunicationOutbox" o
     set status = 'SUPPRESSED', error = 'DUPLICATE_CAMPAIGN_RECIPIENT', "updatedAt" = now()
    from dupes d
   where o.id = d."outboxId" and o.status = 'QUEUED'
  returning o.id
)
delete from "MarketingCampaignRecipient" r using dupes d where r.id = d.id;

create unique index if not exists "MarketingCampaignRecipient_campaign_entity_step_key"
  on "MarketingCampaignRecipient" ("campaignId", "entityType", "entityId", "stepOrder");
