import { requireCurrentUser } from "@/lib/server/auth";
import { route } from "@/lib/server/route";
import { countTasksForTenant } from "@/lib/server/tasks";
import { taskFiltersOf } from "../list-filters";

// The numbers on all tabs of the Tasks page in one answer (FE-09): each is the total GET /api/tasks gives for that tab.
export const GET = route(
  { guard: requireCurrentUser, failed: "Failed to count tasks" },
  ({ request, user }) => countTasksForTenant(user, taskFiltersOf(new URL(request.url).searchParams, user)),
);
