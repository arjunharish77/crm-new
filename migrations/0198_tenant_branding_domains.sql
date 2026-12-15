create unique index if not exists "FileObject_tenant_id_branding_key" on public."FileObject" ("tenantId", id);

create table if not exists public."TenantBranding" (
  "tenantId" text primary key references public."Tenant"(id) on delete cascade,
  "publicKey" text not null unique,
  "displayName" text not null check (length(trim("displayName")) between 1 and 120),
  "logoFileId" text,
  "markFileId" text,
  revision integer not null default 0 check (revision >= 0),
  "domainHostname" text unique,
  "domainToken" text,
  "domainState" text not null default 'NONE' check ("domainState" in ('NONE','PENDING','DNS_VERIFIED','ACTIVE')),
  "domainCheckedAt" timestamptz,
  "domainError" text,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  foreign key ("tenantId", "logoFileId") references public."FileObject"("tenantId", id),
  foreign key ("tenantId", "markFileId") references public."FileObject"("tenantId", id),
  check (("domainState" = 'NONE' and "domainHostname" is null and "domainToken" is null)
      or ("domainState" <> 'NONE' and "domainHostname" is not null and "domainToken" ~ '^[a-f0-9]{64}$')),
  check ("domainHostname" is null or ("domainHostname" = lower("domainHostname") and "domainHostname" !~ '[/ :@*]'))
);
alter table public."TenantBranding" enable row level security;
drop policy if exists tenant_branding_isolation on public."TenantBranding";
create policy tenant_branding_isolation on public."TenantBranding"
  using ("tenantId" = nullif(current_setting('app.tenant_id', true), ''))
  with check ("tenantId" = nullif(current_setting('app.tenant_id', true), ''));
