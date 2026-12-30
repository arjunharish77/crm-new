-- Long texts in the workspace's own fields (review of the portals release, 30 Dec 2026).
--
-- A text field holds up to 10,000 characters, but the index on ("tenantId", "valueString") takes entries of about 2,700
-- bytes at most, so saving a long text failed ("index row size exceeds btree version 4 maximum") and took the other
-- values of the same save with it. No query looks values up by this index: they are read by record and field, which has
-- its own index. No data is changed; an older image works the same without it.
--
-- Idempotent. One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

drop index if exists public."CustomFieldValue_tenantId_valueString_idx";
