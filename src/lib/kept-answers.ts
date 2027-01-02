// What a browser or a company's network may keep (FE-14, audit of January 2027). Nothing that comes from /api, unless its
// address is in this list: these routes say themselves how long their answer may be kept (pictures, files, the
// reference of the API). next.config.ts sends the rule; a header from there wins over the route's own, so a route with a
// header of its own belongs here. tests/kept-answers.test.ts finds one that is missing.
const ID = "[^/]+";
export const KEPT_ANSWERS = [
  "client-config$",
  `communications/whatsapp/(?:chats|templates)/${ID}/files(?:/|$)`,
  "notifications/sse$",
  "portal/(?:assets/|favicon$|robots$|sitemap$)",
  `portals/${ID}/assets/`,
  "public/branding/",
  `public/portal-preview/${ID}/assets/`,
  "public/voice-bot-audio/",
  "v1/openapi\\.json$",
];

export const CACHE_RULES = [
  { source: `/api/:path((?!${KEPT_ANSWERS.join("|")}).*)`, headers: [{ key: "Cache-Control", value: "private, no-store" }] },
  // The pages themselves: asked again each time, so that nobody gets the page of the version before.
  ...["/dashboard/:path*", "/platform-admin/:path*"].map((source) => ({ source, headers: [{ key: "Cache-Control", value: "private, no-cache" }] })),
];
