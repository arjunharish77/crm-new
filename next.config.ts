import type { NextConfig } from "next";
import { LEGACY_REDIRECTS } from "./src/lib/legacy-routes";

// Gap checklist: "Add security headers and browser protections." Confirmed by direct audit
// that this config had zero security headers before this change -- no CSP, frame policy,
// referrer policy, or anything else.
//
// The public form pages ("f/[slug]" and "public-form/[id]") need a deliberately relaxed frame
// policy -- see src/components/forms/EmbedCodeDialog.tsx, which hands tenants a ready-made
// <iframe> snippet to embed those exact pages on their OWN external websites, an arbitrary,
// unknown-in-advance set of origins a blanket X-Frame-Options: DENY would break outright.
// Next.js only overrides a header VALUE when a later rule sets the SAME key for an overlapping
// path (confirmed against the docs and empirically: a later rule that omits a key does NOT
// clear an earlier rule's value for it, it only wins for keys it actually lists) -- so
// X-Frame-Options can't be "unset" for those two routes by a second, more specific rule the
// way Content-Security-Policy's single combined value can. The general rule's `source` below
// instead uses a negative-lookahead to never match those two path prefixes in the first
// place, verified live via curl against a running build (see the checklist writeup for the
// exact header dump) rather than trusted on regex syntax alone.
const CSP_DEFAULT =
  "default-src 'self'; " +
  "script-src 'self' 'unsafe-inline'; " + // NO_FLASH_SCRIPT in app/layout.tsx is a genuine inline <script>; a nonce-based CSP would need per-request middleware plumbing this pass doesn't attempt
  "style-src 'self' 'unsafe-inline'; " + // Tailwind arbitrary values, inline style={{}} usage, and MUI/Emotion's runtime-injected <style> tags (this app is mid-migration off MUI) all need this
  "img-src 'self' data: blob: https:; " + // user-uploaded avatars/attachments/QR codes (data:) and third-party-hosted images referenced in records
  "font-src 'self' data:; " +
  "media-src 'self' blob:; " + // voice samples in the voice bot builder play from a blob: URL; call recordings are same-origin
  // Everything routes through this app's own origin: /api, and /voice-bot for voice bot test
  // calls (Caddy forwards it to the bot service). In development the bot service runs on its own
  // localhost port, so ws://localhost is allowed there only.
  `connect-src 'self'${process.env.NODE_ENV === "production" ? "" : " ws://localhost:* ws://127.0.0.1:*"}; ` +
  "worker-src 'self'; " + // public/push-sw.js, which shows alerts when the CRM isn't open
  "frame-src 'self'; " +
  "frame-ancestors 'none'; " + // the default: nothing may iframe the app itself
  "base-uri 'self'; " +
  "form-action 'self'; " +
  "object-src 'none'";

// No frame-ancestors restriction at all (any site may embed these) and no X-Frame-Options,
// matching the embed feature's actual requirement -- a tenant's customers' websites are
// arbitrary, unknown-in-advance origins, so an allowlist isn't possible here.
const CSP_EMBEDDABLE_FORM =
  "default-src 'self'; " +
  "script-src 'self' 'unsafe-inline'; " +
  "style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob: https:; " +
  "font-src 'self' data:; " +
  "connect-src 'self'; " +
  "base-uri 'self'; " +
  "form-action 'self'; " +
  "object-src 'none'";

// Voice bot test calls use the microphone (the browser still asks first). It's allowed on every
// CRM page because a page reached by in-app navigation keeps the policy of the page first loaded;
// the embeddable form pages below keep it off. Caddy sends the same policy in production.
const SECURITY_HEADERS = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(self), geolocation=(), payment=(), usb=()" },
  { key: "Content-Security-Policy", value: CSP_DEFAULT },
  ...(process.env.NODE_ENV === "production"
    ? [{ key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" }]
    : []),
];

const EMBEDDABLE_FORM_HEADERS = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
  { key: "Content-Security-Policy", value: CSP_EMBEDDABLE_FORM },
];

const nextConfig: NextConfig = {
  output: "standalone",
  // The second guard after .dockerignore (January 2027 audit, OPS-01): a page that builds a file path at run time can
  // make Next copy the whole folder into the image. None of this is read by the running app. The key has to start
  // with "/" so it counts for the routes only: there Next puts the project's folder in front of each pattern, while
  // for its own server files `docs/**` would also take node_modules/<package>/docs. Next copies a top-level .env by
  // another way; .dockerignore keeps that one out.
  outputFileTracingExcludes: {
    "/*": ["deploy", "tests", "docs", "docs-archive", "db-dumps", "storage", "ui-audit-2026-09"].map((folder) => `./${folder}/**/*`).concat("./.env*", "./**/.env*"),
  },
  // Server libraries that Node loads from node_modules at run time instead of being compiled into each of the 1,300
  // routes and pages (the image holds node_modules anyway, see the Dockerfile). Measured 1 Jan 2027: the build
  // needed 5.7 GB with them and ran out of its 6 GB, 5.0 GB without, and it is two minutes faster.
  serverExternalPackages: ["bullmq", "ioredis", "nodemailer", "@sentry/node", "undici", "libphonenumber-js", "tldts"],
  transpilePackages: [
    "@mui/material",
    "@mui/system",
    "@mui/utils",
    "@mui/icons-material",
    "@mui/x-data-grid",
    "@mui/x-date-pickers",
  ],
  experimental: {
    // The proxy passes on at most 10 MB of a request unless told otherwise, which cut off larger uploads.
    // Caddy refuses bodies over 30 MB before they get here.
    proxyClientMaxBodySize: "31mb",
    optimizePackageImports: [],
    webpackBuildWorker: false,
  },
  async headers() {
    return [
      // The agent-panel frame route sets its own headers (a narrow frame-src for the workspace's
      // panel host, microphone and autoplay for that host only) and must not get the app-wide CSP.
      { source: "/:path((?!f/|public-form/|api/integrations/telephony/agent-panel/frame).*)*", headers: SECURITY_HEADERS },
      { source: "/f/:slug*", headers: EMBEDDABLE_FORM_HEADERS },
      { source: "/public-form/:id*", headers: EMBEDDABLE_FORM_HEADERS },
      // The browser asks for this file by itself to see whether it changed.
      { source: "/push-sw.js", headers: [{ key: "Cache-Control", value: "no-cache" }] },
      // Help pictures: their address carries a version, so a browser can keep them.
      { source: "/help/:picture.webp", has: [{ type: "query", key: "v" }], headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }] },
    ];
  },
  // Moved pages (src/lib/legacy-routes.ts). A config redirect answers before any layout or guard
  // renders (the dashboard layout doesn't render pages for platform admins without a tenant,
  // and Settings' admin guard would send a non-admin away before an in-page redirect fired).
  async redirects() {
    return LEGACY_REDIRECTS.map((entry) => ({ ...entry, permanent: false }));
  },
};

export default nextConfig;
