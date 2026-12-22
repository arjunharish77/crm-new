-- Click tracking on every workspace email to leads (owner decisions 22 Dec 2026: "Yes, track clicks
-- too" for one-to-one email, then "All workspace emails to leads": one-to-one, automation/workflow,
-- bulk and API email, as well as campaigns; never sign-in, password-reset, invitation or verification
-- mail, never unsubscribe or preference links; this migration approved by the owner).
--
-- The click redirect (GET /t/c/<token>) only follows a link that is in the email's link catalogue
-- (0199 "CommunicationLinkCatalogue", append-only), so the CRM can't be used as an open redirect.
-- Campaign variants and templates have a catalogue built from their stored template. A one-to-one,
-- automation, bulk or API email is often not a stored template (the composer's HTML, a simple
-- template filled from the record), so its links are catalogued per email, at send time, from the
-- exact HTML sent: scopeKind 'MESSAGE', scopeId = the outbox message id, variantKey '-'.
--
-- Only two checks are widened ('MESSAGE' allowed; a MESSAGE scope has no variant, like TEMPLATE).
-- No data is rewritten; the append-only trigger, grants and row security are untouched. No role,
-- password or LOGIN appears here. Works when run by the non-superuser migration owner. Idempotent.
-- One transaction (the runner's).
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table public."CommunicationLinkCatalogue"
  drop constraint if exists "CommunicationLinkCatalogue_scopeKind_check";
alter table public."CommunicationLinkCatalogue"
  add constraint "CommunicationLinkCatalogue_scopeKind_check"
  check ("scopeKind" in ('CAMPAIGN_VARIANT', 'TEMPLATE', 'MESSAGE'));

alter table public."CommunicationLinkCatalogue"
  drop constraint if exists "CommunicationLinkCatalogue_scope_shape";
alter table public."CommunicationLinkCatalogue"
  add constraint "CommunicationLinkCatalogue_scope_shape"
  check (("scopeKind" in ('TEMPLATE', 'MESSAGE')) = ("variantKey" = '-'));

comment on table public."CommunicationLinkCatalogue" is 'P3 WP-3L: append-only link catalogue per campaign variant / template, and (0208) per email for non-campaign workspace mail: link key, label, sanitized URL (no query values), the only redirect target allowed.';
