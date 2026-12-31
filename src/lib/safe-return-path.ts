// Where to send someone after they sign in (UI/UX plan B16). Links from emails and notifications
// reach /login as ?from=<path>; only a same-origin app path is ever used, so a crafted link can't
// send people to another site after they sign in.
const NEVER_RETURN_TO = ["/login", "/register", "/api", "/reset-password", "/bootstrap"];

export function safeReturnPath(from: string | null | undefined, origin: string): string | null {
    if (typeof from !== "string" || !from.startsWith("/") || from.startsWith("//") || from.includes("\\")) return null;
    let url: URL;
    try {
        url = new URL(from, origin);
    } catch {
        return null;
    }
    if (url.origin !== origin) return null;
    if (NEVER_RETURN_TO.some((prefix) => url.pathname === prefix || url.pathname.startsWith(`${prefix}/`))) return null;
    return `${url.pathname}${url.search}${url.hash}`;
}

// Pages people open without being signed in (invitation and password links, public forms, survey,
// unsubscribe and reply-to confirmation links, the help centre). A background request that answers 401 on one of
// these must not send the visitor to /login: on 16 Dec 2026 the inbound-call popup's lead-status
// load did exactly that on every one of them, so invited users could never set a password.
const PUBLIC_PAGE_PREFIXES = [
    "/login", "/register", "/forgot-password", "/reset-password", "/accept-invitation", "/bootstrap",
    "/case-survey", "/agency", "/book", "/portal-upload", "/portal-preview", "/reply-to", "/unsubscribe", "/preferences", "/t", "/f", "/public-form", "/help",
];

export function isPublicPagePath(pathname: string): boolean {
    return PUBLIC_PAGE_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

// The /login URL that brings the user back to where they are now.
export function loginPathFromHere(extra?: Record<string, string>): string {
    if (typeof window === "undefined") return "/login";
    const params = new URLSearchParams(extra);
    const here = `${window.location.pathname}${window.location.search}`;
    if (safeReturnPath(here, window.location.origin)) params.set("from", here);
    const qs = params.toString();
    return qs ? `/login?${qs}` : "/login";
}
