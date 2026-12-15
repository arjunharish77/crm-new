-- P3 WP-3M (reduced, P3-Q16: CSV import into existing CRM records only; report
-- docs/communications-p3/reports/WP-3M-REPORT.md): the per-row outcome of a CSV import.
--
--   "ImportJob"."report"  jsonb, nullable (no default: no table rewrite).
--        { version: 1, entries: [[row, outcome C/U/S/F, record id, reason, notes[]], ...],
--          gaps: [[from, to], ...], processedUntil }
--        Written when an import finishes (or is marked failed after its last attempt); read only by
--        GET /api/integrations/csv/jobs/{id}/report, which builds the downloadable CSV (every cell through
--        csv-safe.ts). Not part of the jobs list response. Stored values stay raw; neutralising happens on
--        export. It holds row numbers, record ids, outcome reasons and do-not-contact notes, no row data.
--
-- Why a column (and not "errors" / "stats" / "progress"): "errors" and "stats" are returned for the 50
-- most recent jobs on every poll of the imports list, and "progress" is the resume state of a running job.
--
-- Grants: none needed (table-level grants on "ImportJob" cover the new column; row security unchanged).
-- Timeouts as 0165-0197. The runner applies this file in one transaction. Works when run by the
-- non-superuser migration owner (no CREATEROLE, no BYPASSRLS). Idempotent.
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table public."ImportJob" add column if not exists "report" jsonb;

do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public."ImportJob"'::regclass and conname = 'ImportJob_report_shape') then
    alter table public."ImportJob" add constraint "ImportJob_report_shape"
      check ("report" is null or (jsonb_typeof("report") = 'object' and jsonb_typeof("report"->'entries') = 'array'));
  end if;
end
$$;

comment on column public."ImportJob"."report" is 'P3 WP-3M: every row''s outcome and reason (compact), for the downloadable import report. No row data.';
