-- Call campaigns: the next call starts by itself (docs/crm/FIRST_CONTACT_PLAN.md, decision 6; owner, 31 Dec 2026).
--
-- "CallCampaign"."dialler": MANUAL, as before (Get next call); AUTO, the next call starts after a pause; PREVIEW, the
-- next person's details open and the agent presses Call. "diallerPause": the pause in seconds.
-- Two columns with a constant default, so no row is rewritten. An older image ignores them: its campaigns are MANUAL.
--
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table public."CallCampaign" add column if not exists "dialler" text not null default 'MANUAL';
alter table public."CallCampaign" add column if not exists "diallerPause" integer not null default 10;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'CallCampaign_dialler_check') then
    alter table public."CallCampaign" add constraint "CallCampaign_dialler_check" check ("dialler" in ('MANUAL', 'AUTO', 'PREVIEW') and "diallerPause" between 0 and 300);
  end if;
end $$;
