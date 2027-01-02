import { requireCurrentUser } from "@/lib/server/auth";
import { logEvent } from "@/lib/server/logger";
import { route } from "@/lib/server/route";
import { readPageSpeed } from "@/lib/page-speed";

// One line in the server's log per page somebody opened (page-speed.ts). `scripts/page-speed-report.js` sums them up.
export const POST = route(
  { guard: requireCurrentUser, body: "json", maxBytes: 2048, failed: "The page's speed couldn't be noted" },
  ({ body }) => {
    const speed = readPageSpeed(body);
    if (speed) logEvent("info", "page.speed", { ...speed, userId: undefined }); // which page, not who
    return new Response(null, { status: 204 });
  },
);
