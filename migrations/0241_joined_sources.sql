-- A lead that arrives under a source that was joined to another gets that one's name (owner, 1 Jan 2027; release C).
--
-- In the database, because leads are written in many places (forms, API, ads, agencies, imports, portals, merges) and each
-- has to do the same. One look at "LeadSourceName" by its key, and only when the source is written.
--
-- Apart from 0240 on purpose, as 0238: here the lock on "Lead" is the first and only one. Idempotent.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- "security definer": whoever saves a lead needs no right on "LeadSourceName", and only the lead's own workspace is read.
create or replace function public.lead_joined_source() returns trigger language plpgsql
security definer set search_path to 'pg_catalog', 'pg_temp' as $$
declare kept text;
begin
  select n."intoName" into kept from public."LeadSourceName" n
   where n."tenantId" = new."tenantId" and n."key" = lower(btrim(new.source)) and n."state" = 'JOINED';
  if kept is not null then new.source := kept; end if;
  return new;
end $$;
revoke all on function public.lead_joined_source() from public;

drop trigger if exists lead_joined_source on public."Lead";
create trigger lead_joined_source before insert or update of source on public."Lead"
  for each row when (new.source is not null and new.source <> '') execute function public.lead_joined_source();
