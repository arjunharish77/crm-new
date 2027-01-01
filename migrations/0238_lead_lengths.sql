-- A last guard on the lengths of a lead's texts, far above what the CRM itself accepts (audit of January 2027, release B:
-- INT-14).
--
-- NOT VALID: rows from before aren't looked at, but one that is longer can't be changed until it is shortened. Count them
-- before this runs (docs/ops/OPERATIONS.md).
--
-- Apart from 0237 on purpose: that one holds a weaker lock on "Lead" when it gets here, and asking for the strongest then
-- can end in a deadlock with somebody who is saving a lead. Here it is the first and only lock, held for a moment.
--
-- An older image works on it: what it refuses, that image answers with an error. Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '30s';

alter table public."Lead"
  drop constraint if exists "Lead_lengths_check",
  add constraint "Lead_lengths_check" check (
    length(name) <= 1000 and length(email) <= 320 and length(phone) <= 100 and length(company) <= 1000 and length(source) <= 1000
  ) not valid;
