-- PHASE TWO ONLY: deploy/verify the ID-aware CRM reader on every web instance first.
-- Intentionally outside migrations/: deploy.sh migrates before replacing the reader image.
-- See docs/communications-phase-0/NOTIFICATION_ID_ROLLOUT.md. Not automatic deployment.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create or replace function public.notify_crm_notification_insert()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  perform pg_catalog.pg_notify('crm_notifications', pg_catalog.json_build_object('id', new.id)::text);
  return new;
end;
$$;

commit;
