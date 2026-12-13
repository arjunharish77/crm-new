-- When a suspended workspace is reactivated:
--   * queued messages more than 7 days past their send time are cancelled instead of sent late;
--   * after a suspension of more than 7 days, delayed automation steps and webhook deliveries more
--     than 7 days overdue are cancelled too, and paused campaigns stay paused.
-- 1. When the current suspension started (set on suspend, cleared on reactivation). A workspace
--    suspended before this column existed has null and is treated as "suspended for longer than
--    7 days" when it is reactivated (the safe side).
alter table "Tenant" add column if not exists "suspendedAt" timestamptz;

-- 2. CANCELLED must be an allowed status wherever these rows are cancelled. CommunicationOutbox and
--    MarketingCampaignRecipient have inline CHECKs without it; AutomationQueue and WebhookOutbox
--    have none today, but any check added later is extended the same way. Each status CHECK keeps
--    its values and gains CANCELLED; constraint names are looked up, not assumed.
do $$
declare
  target text;
  c record;
  allowed text[];
begin
  foreach target in array array['CommunicationOutbox', 'MarketingCampaignRecipient', 'AutomationQueue', 'WebhookOutbox'] loop
    for c in
      select con.conname, pg_get_constraintdef(con.oid) as def
      from pg_constraint con
      join pg_class rel on rel.oid = con.conrelid
      join pg_namespace ns on ns.oid = rel.relnamespace
      where ns.nspname = 'public' and rel.relname = target and con.contype = 'c'
        and pg_get_constraintdef(con.oid) like 'CHECK ((status = ANY%'
    loop
      allowed := array(select (regexp_matches(c.def, '''([^'']+)''', 'g'))[1]);
      continue when 'CANCELLED' = any(allowed);
      execute format('alter table public.%I drop constraint %I', target, c.conname);
      execute format('alter table public.%I add constraint %I check (status = any (%L::text[]))', target, c.conname, allowed || 'CANCELLED'::text);
    end loop;
  end loop;
end $$;
