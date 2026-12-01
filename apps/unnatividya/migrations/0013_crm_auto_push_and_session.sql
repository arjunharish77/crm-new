-- Facts, CMS and tools plan, Wave 3 (answers Q11 and Q12).

-- Q11: when a lead is sent to the CRM automatically. OFF = manual push only; ON_SAVE = when the
-- contact details are saved; AFTER_EMAIL_VERIFIED = after the email code is verified (default).
alter table crm_sync_config add column if not exists auto_push_trigger text not null default 'AFTER_EMAIL_VERIFIED';
alter table crm_sync_config drop constraint if exists crm_sync_config_auto_push_trigger_check;
alter table crm_sync_config add constraint crm_sync_config_auto_push_trigger_check
  check (auto_push_trigger in ('OFF', 'ON_SAVE', 'AFTER_EMAIL_VERIFIED'));
-- The old on/off switch now follows the trigger.
update crm_sync_config set auto_push_enabled = (auto_push_trigger <> 'OFF'), updated_at = now();

-- Failed sends are retried (crm_sync_config.retry_config: maxAttempts, backoffMs) at this time.
alter table crm_sync_attempt add column if not exists next_attempt_at timestamptz;
create index if not exists crm_sync_attempt_due_idx on crm_sync_attempt(status, next_attempt_at);

-- Q12: the admission session shown across the site ("2026-27"). The admin changes it once, after
-- fees and UGC-DEB status have been rechecked for the new session.
insert into site_setting (key, value) values ('site.currentSession', '"2026-27"'::jsonb)
  on conflict (key) do nothing;
