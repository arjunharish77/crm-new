-- Communications P3 WP-3P (load tests, docs/communications-p3/reports/WP-3P-LOAD-REPORT.md): one index.
--
--   comm.attempt_result ("finishedAt")
--        The rolling 24-hour account reads filter comm.attempt_result by "finishedAt" with no index on it,
--        so every read scans the whole table: getAccountSendingStatus (comm-reputation.ts, called by
--        accountHeadroomNow on EVERY campaign dispatch pass, by the reputation job and by the Super Admin
--        reputation / Email health pages). The table is append-only and keeps growing (no purge), so the
--        cost grows with all past sends, not with the last 24 hours. With the index the read covers only
--        the last 24 hours.
--
-- Plain CREATE INDEX (the table is small before go-live; it is append-only and written only by the
-- communications service, which retries a blocked insert). If the table is already large when this runs,
-- build it beforehand with CREATE INDEX CONCURRENTLY under the same name; this file then skips it.
-- Grants: none (indexes carry no privileges). Row security unchanged. Timeouts as 0165-0205. The runner
-- applies this file in one transaction. Works when run by the non-superuser migration owner (it owns the
-- comm schema tables, migration 0172). Idempotent.
set local lock_timeout = '5s';
set local statement_timeout = '120s';

create index if not exists attempt_result_finished_idx on comm.attempt_result ("finishedAt");
