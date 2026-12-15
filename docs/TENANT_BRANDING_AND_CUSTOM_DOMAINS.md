# Tenant branding and custom CRM subdomains

Updated 14 December 2026. Implemented locally; not applied to the normal development database or deployed. Read [the handoff](TENANT_BRANDING_HANDOFF.md) for verification and release limits.

## Approved scope

- One custom subdomain per tenant, on a domain the tenant controls: `customdomain.unext.com`, `app.unext.com` or `crm.unext.com`.
- Tenant-specific sign-in links on the existing platform domain as well.
- Tenant logos in the workspace menu/mobile header, tenant sign-in and public CRM forms. Forgot/reset pages also use the public branding resolver.
- Root domains such as `unext.com`, shared hosting subdomains, wildcard domains, platform administration branding, email/invoice branding and favicons are outside this release.
- The independent Unnati Vidya website is unchanged.

## For the tenant administrator

Open **Settings → Workspace → Branding & domain**. The Workspace profile also links there.

### Save your identity

1. Enter a display name. It labels the logo for assistive technology and is the text fallback when no logo exists.
2. Choose a logo and optionally a compact icon. The icon is useful in the collapsed menu and mobile header; otherwise the full logo is contained in the small box, without cropping.
3. Check light and dark previews. A dark logo may need a transparent or contrasting design to remain readable in dark mode.
4. Select **Save branding**. Replace or remove either image with the same controls. Discard abandons the unsaved draft.
5. Copy the generated sign-in link, for example `https://app.unnatify.com/login?workspace=<public-branding-key>`.

The display name is separate from the legal/company name in Workspace profile. Removing both images keeps the tenant's name/initial fallback. An entirely unconfigured tenant retains the standard Unnatify logo. Branding hints never choose an authenticated user's tenant or change their permissions.

Accepted uploads are still PNG, JPEG or WebP, at most **2 MB per image**. The server decodes the bytes, rejects other formats/animated or oversized rasters, strips metadata, and re-encodes PNG. Logo derivatives fit inside 1200×400 pixels; compact icons inside 256×256 pixels, preserving aspect ratio. SVG and GIF uploads are refused. These limits are implementation choices for this release, not extra owner decisions.

Only the sanitised derivatives currently referenced by the tenant are deliberately public. Private attachments do not become public. No antivirus engine is configured; raster conversion must not be described as malware scanning.

### Connect a custom subdomain

1. Save/discard any identity draft first.
2. Enter `customdomain.unext.com`, without `https://`, a port or a path. Select **Add subdomain**.
3. Copy the two generated DNS records into the DNS provider managing `unext.com`:

| Type | Full DNS name | Value |
|---|---|---|
| CNAME | `customdomain.unext.com` | `app.unnatify.com` when that is the platform's canonical APP_URL host |
| TXT | `_unnatify-verification.customdomain.unext.com` | The exact `unnatify-verification=…` value generated for this tenant/domain |

Some providers expect names relative to the zone: `customdomain` and `_unnatify-verification.customdomain`. Do not append `unext.com` twice. A CNAME cannot coexist with an A/AAAA record at the same name; change only records for this chosen CRM subdomain.

4. If using Cloudflare or another DNS proxy, choose **DNS only** for the CNAME. This version verifies the actual CNAME; proxied/flattened records will not pass.
5. Keep both records, wait for DNS propagation and select **Verify DNS & HTTPS**.
6. **Connected** means the CRM verified ownership/routing and received a valid HTTPS response identifying the same saved workspace/domain. Only then does the UI offer **Open sign-in**.

The first certificate can take longer than the bounded HTTPS probe. Keep the records in place and retry. The pending-state message is deliberate; DNS verification alone is not activation. An operator can open `https://customdomain.unext.com/login` to complete/check the first TLS handshake, then repeat verification.

### Statuses and recovery

| State/message | Meaning and next action |
|---|---|
| DNS setup needed | Exact TXT ownership proof and/or canonical CNAME is missing. Check spelling, DNS-only mode and propagation. |
| DNS verified · HTTPS pending / platform setup required | DNS is correct, but the operator has not enabled the custom-domain infrastructure. |
| DNS verified · HTTPS pending / HTTPS not ready | HTTPS handshake/probe failed, timed out, redirected, was truncated, or returned a different identity. Check Caddy, ports, DNS and certificate logs, then retry. |
| Connected | Both checks passed on the last verification. Runtime host checks still apply. |
| Domain already assigned | A different tenant holds this hostname. No automatic reassignment occurs. The original tenant must release it, or the platform operator must investigate ownership through the approved support process. |
| Branding changed / reload required | Another session changed the revision while a save/check was in flight. Reload saved branding and repeat the action. |

### Remove or replace the domain

Select **Remove domain** and confirm. The saved mapping/proof is removed; records, users and logo stay intact. If removal was performed through that same custom host, the browser moves to the canonical branded sign-in link. Remove the DNS records from the provider afterwards. Add/verify a new subdomain as a separate operation. A re-added domain gets a new proof token.

The existing platform address remains available throughout. Previously issued certificates may remain in Caddy's persistent cache; they do not authorise CRM access after removal. The CRM rechecks the exact saved host mapping on every protected request.

## For the platform operator

### Prerequisites

Do not activate from a partial/shared working-tree check. Resolve the release blockers recorded in the handoff, use the current approved deployment runbook, and verify the deployed image contains the new migration/routes/UI together.

- Apply migration `0198_tenant_branding_domains.sql` using the existing migration runner. Refresh restricted tenant-role grants using the existing role setup procedure after adding the new table. Do not give the Communications service access to `TenantBranding`, `FileObject` or general CRM tables.
- `APP_URL` must remain the **canonical public HTTPS CRM address**, e.g. `https://app.unnatify.com`. Do not replace it with an individual tenant's address. `APP_DOMAIN`/`API_DOMAIN` retain their normal meaning.
- Deploy the new Caddyfile. It shares the existing CRM response/security/maintenance policies between explicit platform hosts and the custom-host listener. Its Unnati Vidya site blocks are unchanged.
- Caddy must reach `http://web:3000` over the existing private `edge` network. Its `ask` endpoint is `/api/internal/tenant-domains/allow?domain=<hostname>`; public `/api/internal/*` remains blocked.
- Public ports 80/443 must reach Caddy; outbound DNS/ACME access must work. Preserve the `caddy-data` and `caddy-config` volumes. If a tenant has CAA records, they must permit the configured ACME issuer.
- The canonical CNAME target's public A/AAAA records must lead directly to this Caddy server. A CDN/proxy in front of the target needs separate validation; do not enable this first version behind an untested proxy.
- Keep the existing private file-storage volume available to web. This feature uses the configured local/S3 abstraction and tenant storage accounting; local VPS storage requires the existing persistent `FILE_STORAGE_ROOT` volume and normal backup policy.

### Environment setting

Both example environment files document:

```dotenv
TENANT_CUSTOM_DOMAINS_ENABLED=false
```

`false` is the initial/release default. Logo uploads and branded platform links work without custom-domain activation. DNS instructions/checking can be prepared when APP_URL is public HTTPS, but the UI will say platform setup is required. Existing canonical-domain traffic does not need a custom-domain database lookup.

No real `.env` file was changed in this implementation.

### Controlled activation commands

These are **operator instructions, not commands already executed**. First complete the normal approved build/migration/deployment and backup gates. Validate the new Caddy configuration before enabling the flag. Run each command separately from the repository on the VPS:

```bash
cd /opt/unnatify-crm
```

```bash
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env config --quiet
```

```bash
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
```

Edit the existing deployment environment with your server editor; set the following once, preserving all other settings:

```bash
nano deploy/vps/.env
```

```dotenv
APP_URL=https://app.unnatify.com
TENANT_CUSTOM_DOMAINS_ENABLED=true
```

Keep `APP_DOMAIN=app.unnatify.com` and the current `API_DOMAIN`. APP_URL should already be correct; change it only if it is wrong. Protect and back up the environment/keyring using the existing deployment procedure; do not print them or regenerate existing keys.

Recreate only web from the already-approved local image to load the environment:

```bash
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env up -d --no-deps --no-build --pull never --force-recreate web
```

```bash
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
```

```bash
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env ps web caddy
```

```bash
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env logs --since=5m --tail=100 web caddy
```

Do not use `down`, remove volumes, rebuild the independent website or restart unrelated services for this activation. Caddy is shared infrastructure: its reload must preserve the existing platform and website routes.

### Live acceptance before declaring completion

- Canonical CRM health, sign-in, APIs, public forms and the existing independent website still respond normally.
- Public `https://app.unnatify.com/api/internal/tenant-domains/allow?domain=…` returns 404.
- A known tenant's exact DNS records verify, certificate issuance succeeds, the browser shows valid HTTPS, and the CRM then shows Connected.
- A different tenant cannot register the same hostname or access records/forms/assets through it.
- Unknown/unverified hosts do not receive certificates or CRM access. A revoked DNS proof stops host access after the bounded proof cache expires (up to 60 seconds); database removal/suspension is checked without a host-row cache.
- Sign in on the custom domain with its own account; wrong-workspace account requests are refused. Existing password, MFA, session and role guards still run.
- Replace/remove an image and check workspace, branded sign-in and public form on a real device, including dark mode. Public assets cache for at most 60 seconds and change URL on replacement.
- Remove the domain and test with a previously cached certificate: access must still be denied.
- Set the flag false/recreate web as a rollback drill: canonical CRM works, custom-domain requests fail closed even when a certificate is cached.

### Rollback

Set `TENANT_CUSTOM_DOMAINS_ENABLED=false` and recreate web as above. This disables custom-domain routing; canonical links, records and logo settings remain available. Restore the earlier validated Caddy configuration through the normal release procedure if required. The migration is additive: do not drop branding/file rows or delete storage volumes to roll back application code.

## Boundaries and technical notes

- One `TenantBranding` row per tenant; unique public key and unique optional hostname. Composite tenant/file foreign keys prevent referencing another tenant's file. RLS applies to tenant execution.
- Workspace-admin checks use saved active Tenant/User/Role inside the write transaction. Impersonated sessions cannot mutate branding. Mutations and their AuditLog rows commit together. Logo saves use optimistic revisions; stale network verification results cannot activate a replaced mapping/revision.
- Unauthenticated readers have fixed-purpose lookups by exact public branding key, exact saved domain, exact public form ID, or currently referenced sanitised asset. They use the existing system pool and never accept an arbitrary tenant context or SQL. Include these new boundaries in future system-caller inventories.
- Public form load/submit/progress temporarily scope execution from the form's saved tenant and restore the parent context. Existing module gates, field validation and anti-abuse rules still apply.
- External developer APIs, SCIM, provider callbacks, internal services, signed download/report links and voice-bot service traffic retain their canonical URLs. No integration URL is rewritten by branding.
- Both present verified browser credentials (Bearer and cookie) are checked against the saved host tenant; neither can conceal a foreign tenant credential. Cookies are host scoped. There is no shared-domain cookie or automatic SSO between the platform and a tenant-owned domain. System-generated email/reset/invitation links retain their existing canonical URL policy; their branding is not silently expanded here. Existing recovery links and authentication semantics are preserved.
- Image derivatives are intentionally public. Failed/ambiguous storage/commit cleanup may leave a private orphan rather than delete a possibly committed logo; use the normal storage reconciliation process. Global concurrent storage reservations and antivirus provisioning remain existing platform concerns.
- DNS cache is bounded to 500 proofs, positive TTL 60 seconds and negative TTL 5 seconds. Explicit Verify performs a fresh check. HTTPS probing uses the existing pinned outbound SSRF guard, no redirects, a 20-second deadline and a 2 KB response cap.

The TLS approach follows Caddy's [On-Demand TLS documentation](https://caddyserver.com/docs/automatic-https#on-demand-tls) and [permission endpoint configuration](https://caddyserver.com/docs/caddyfile/options#on-demand-tls). Local configuration validation is not evidence that a real tenant certificate was issued.
