import { route } from "@/lib/server/route";
import { readStartUp } from "@/lib/server/start-up";

// Who opens the page, and what every page of the CRM asks for when it opens, in one answer (start-up.ts). No guard:
// "nobody" is an answer here as it is for /auth/me, and so is somebody who has a password to replace first.
export const GET = route({ failed: "The page couldn't be started" }, async ({ request }) => readStartUp(request));
