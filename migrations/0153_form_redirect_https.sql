-- A public form's redirect must be an https:// address. Forms are served from the CRM's own
-- origin, so a javascript:/data: redirect ran script in the visitor's signed-in session. Blank
-- every other value wherever a redirect is kept: the column, the live config (which the public
-- form reads), unpublished drafts and the published-version history. A blanked form shows its
-- success message instead of redirecting.

update "Form"
set "redirectUrl" = null
where "redirectUrl" is not null and btrim("redirectUrl") <> '' and "redirectUrl" !~* '^\s*https://[^/\s@]+';

update "Form"
set config = jsonb_set(config, '{redirectUrl}', 'null'::jsonb)
where jsonb_typeof(config -> 'redirectUrl') = 'string'
  and btrim(config ->> 'redirectUrl') <> ''
  and (config ->> 'redirectUrl') !~* '^\s*https://[^/\s@]+';

update "Form"
set draft = jsonb_set(draft, '{config,redirectUrl}', 'null'::jsonb)
where jsonb_typeof(draft -> 'config' -> 'redirectUrl') = 'string'
  and btrim(draft -> 'config' ->> 'redirectUrl') <> ''
  and (draft -> 'config' ->> 'redirectUrl') !~* '^\s*https://[^/\s@]+';

update "FormVersion"
set config = jsonb_set(config, '{redirectUrl}', 'null'::jsonb)
where jsonb_typeof(config -> 'redirectUrl') = 'string'
  and btrim(config ->> 'redirectUrl') <> ''
  and (config ->> 'redirectUrl') !~* '^\s*https://[^/\s@]+';
