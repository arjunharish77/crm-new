"use client";

export const PAGE_CONTENT_ID = "page-content";

// "Skip to content" (UI review 23 Dec 2026, N7): the first thing Tab reaches. It moves the focus past
// the menu and the top bar, so the next Tab is the page's own first control. The address stays as
// it is, because pages keep their state there.
export function SkipLink() {
    return (
        <a
            href={`#${PAGE_CONTENT_ID}`}
            onClick={(event) => {
                const target = document.getElementById(PAGE_CONTENT_ID);
                if (!target) return;
                event.preventDefault();
                target.focus({ preventScroll: true });
                target.scrollIntoView({ block: "start" });
            }}
            className="sr-only rounded-md border bg-card px-4 py-2 text-sm font-medium text-foreground shadow-lg focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[100] focus:px-4 focus:py-2 focus:outline-none focus:ring-2 focus:ring-ring"
        >
            Skip to content
        </a>
    );
}
