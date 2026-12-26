import { queryOneAsSystem } from "@/lib/db/query";

/**
 * Whether this person already got this notice about this thing in the last hours. For scheduled jobs that
 * see the same problem on every run: the notification itself is the mark, so nothing else has to be kept.
 * `type` is the notice's data.type or data.event; `key` and `id` name the thing in its data.
 */
export async function toldRecently(input: { userId: string; type: string; key: string; id: string; hours: number }): Promise<boolean> {
  const row = await queryOneAsSystem<{ id: string }>(
    `select id from "Notification"
     where "userId" = $1 and "createdAt" > now() - make_interval(hours => $5)
       and coalesce(data->>'type', data->>'event') = $2 and data->>$3 = $4
     limit 1`,
    [input.userId, input.type, input.key, input.id, input.hours],
  );
  return !!row;
}
