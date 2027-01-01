# Tenant branding and custom CRM subdomains

## What it is

Each workspace can show its own logo and compact icon in the workspace menu/mobile header, on its own sign-in page and on public CRM forms, get a branded sign-in link on the platform domain (`https://app.unnatify.com/login?workspace=<public-branding-key>`), and connect **one** tenant-owned CRM subdomain (for example `crm.u-next.com`) served by Caddy with on-demand TLS. This is the first part of the owner's "full white-label" decision (audit decision 8).

## How it works

- **Settings › Workspace › Branding & domain** (Tenant Admin). Display name (alt text and fallback), logo and optional icon (PNG/JPEG/WebP ≤ 2 MB; decoded, metadata stripped, re-encoded PNG; logo fits 1200×400, icon 256×256; SVG and GIF refused); light/dark previews; optimistic revisions; mutations audited. Only the sanitised derivatives in use are public (cached ≤ 60 s, URL changes on replacement).
- **Custom subdomain wizard:** enter the hostname → add two DNS records at the tenant's DNS provider: `CNAME <host> → app.unnatify.com` (DNS only, not proxied) and `TXT _unnatify-verification.<host> → unnatify-verification=…` → **Verify DNS & HTTPS** → "Connected" only after DNS proof and a valid HTTPS response identifying the same workspace. States: DNS setup needed; DNS verified · HTTPS pending (platform setup required / not ready); Connected; Domain already assigned; Branding changed / reload required. Remove domain is a separate action; a re-added domain gets a new proof token.
- **Platform side:** migration **0198** (`TenantBranding`, one row per tenant, unique public key and hostname, composite tenant/file FKs, RLS); Caddy custom-host listener with `on_demand_tls` `ask` endpoint `/api/internal/tenant-domains/allow?domain=<host>` (public `/api/internal/*` stays 404); flag `TENANT_CUSTOM_DOMAINS_ENABLED`; `APP_URL` stays the canonical `https://app.unnatify.com`. Every protected request re-checks the saved host mapping; cookies are host-scoped (no shared-domain SSO); proof cache 500 entries, 60 s positive / 5 s negative TTL; HTTPS probe through the pinned SSRF guard, no redirects, 20 s, 2 KB.
- System emails, reset/invitation links, APIs, SCIM, provider callbacks and signed links keep canonical URLs; no integration URL is rewritten by branding.

- **Portals have their own addresses** ([portals](portals.md), 30 Dec 2026, local), several per workspace and apart from the one for the CRM itself. Same proof by DNS; the check for certificates answers for both.

## Owner decisions

- Audit decision 8 (3 Dec 2026): **full white-label** — per workspace subdomain or custom domain, branded login, logo and colours, system emails from the customer's own verified domain, no Unnatify mention; base domain, TLS and cross-domain session details to decide when it starts.
- 14 Dec 2026: each tenant's own logo replaces the Unnatify logo; scope = signed-in workspace, tenant sign-in pages and public CRM forms; branded login via tenant links on the CRM domain **and** verified custom domains; custom domain = tenant-owned **subdomain** only (no apex); **one custom subdomain per tenant**; branding and custom domains take priority while Communications continues.
- Out of this release by implementation choice (not owner decisions): apex domains, wildcard/shared-hosting subdomains, platform-admin branding, email/invoice branding, favicons.
- 16 Dec 2026: custom CRM subdomains switched on (`TENANT_CUSTOM_DOMAINS_ENABLED=true`), owner-approved.
- 16 Dec 2026: platform mail (invitations, resets, security notices) always comes from `no-reply@auth.unnatify.com` with workspace branding inside; sending those from client domains would be a new feature.

## Done

| Item | Status | Release |
|---|---|---|
| **A new or removed client address takes up to 5 seconds to work (ATK-08):** the list of addresses is kept that long in the web process | locally tested, 1 Jan 2027 (release B of the audit) | not deployed |
| Tenant branding editor/resolver, branded links, domain DNS/HTTPS wizard, Caddy permission endpoint and host guards (0198), Workspace profile reflow, regional-settings contract cleanup (UI-01, UI-02, UI-03) | deployed | `sha-7eafaae` (15 Dec); Caddy recreated with the new Caddyfile (validate OK, `sharp` OK in web) |
| Custom subdomains switched on: flag true, web recreated, Caddy reloaded; checks: web healthy, public allow endpoint 404, health/login/unnatividya.com 200, public pages stay put | deployed | 16 Dec 2026 ~17:24 IST |

## Pending

- **UNext `crm.u-next.com` waiting on their DNS:** UNext adds `CNAME crm.u-next.com → app.unnatify.com` (DNS only) and `TXT _unnatify-verification.crm.u-next.com`, then Verify DNS & HTTPS (P2 ledger 16 Dec). Rollback: flag false + recreate web.
- Live acceptance list (first real domain): certificate issuance; another tenant can't register the host or reach records/forms/assets through it; unknown hosts get no certificate; revoked DNS proof stops access within 60 s; sign-in on the custom domain refuses wrong-workspace accounts; image replace/remove on a real device incl. dark mode; removal with a cached certificate still denies; flag-off rollback drill (archived TENANT_BRANDING_AND_CUSTOM_DOMAINS.md "Live acceptance").
- Manual zoom/accessibility/real-device checks of the branding pages (branding handoff).
- Rest of white-label (decision 8): workspace colours/theme, system and business email from the customer's verified domain for platform mail (new feature idea), invoices/PDF branding, favicons, no Unnatify mention anywhere, own domains for form redirects (phase A decision 10: phase C) (phase C).
- Failed/ambiguous storage cleanup can leave private orphan files; global storage reservations and antivirus remain platform concerns (branding doc boundaries).
- Super Admin can set a workspace's logo, name and domain on the workspace page, Branding & domain tab (UI-20): built 23 Dec 2026, deployed 25 Dec 2026 (`b0b244f`). Example addresses no longer use a customer's name.

## Known issues / risks

- Caddy is shared with the website: reloads must keep both; after a Caddyfile change, recreate Caddy (single-file bind mount).
- CAA records on a tenant domain must allow the ACME issuer; a CDN/proxy in front of the CNAME target is untested.

## Where the code is

`src/lib/server/tenant-branding-*.ts`, `tenant-domain-host.ts`, `src/app/dashboard/settings/workspace/branding*`, `src/app/api/public/branding/`, `src/app/api/internal/tenant-domains/`, `deploy/vps/caddy/Caddyfile`, migration 0198, smoke `scripts/tenant-branding-*` (native 26/27 checks), evidence `ui-branding-2026-12-14` (archived).

## Older sources

`TENANT_BRANDING_AND_CUSTOM_DOMAINS.md` (operator and tenant instructions, activation commands), `TENANT_BRANDING_HANDOFF.md`, `UI_UX_CONSOLIDATED_REVIEW_2026-12-14.md` §1/UI-01–UI-03, `ui-branding-2026-12-14/` (screenshots + `verification.json`), `ui-review-2026-12-14/` (evidence), `communications-p2/LEDGER.md` (16 Dec), `PRODUCT_READINESS_AUDIT.md` §10 Q7.
