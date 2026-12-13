-- The RFC 6238 time step of the last TOTP code accepted for this user.
-- A code is accepted only if its step is newer, so a code can't be replayed inside its +/-30 s
-- drift window. Null = no code used yet (every existing user; nothing to backfill).
alter table "User" add column if not exists "mfaLastTotpStep" bigint;
