import { createHash, randomUUID } from "crypto";
import { NextResponse } from "next/server";
import { executeAsSystem, queryOneAsSystem } from "@/lib/db/query";

// A signed request is worked on once (ATK-10, audit of January 2027). The signature covers the time and the body, so a
// copy of a request would be accepted for as long as its time is: up to ten minutes. It is remembered in
// "TelephonyWebhookNonce" under provider 'inbound', two days long (housekeeping.ts). The row's id says how far it came:
//   open:<random>              somebody is working on it
//   done:<random>:<record id>  it was done; the record it made, when there is one
// A request that made nothing (an error, a body that wasn't valid) is forgotten, so it can be sent again as it is.

/** So long a request may take. After that its process is taken for dead, and a repeat does the work. */
const UNFINISHED_SECONDS = 120;

export type SignedRequest = { kind: "inbound" | "telephony"; tenantId: string; timestamp: string | null; rawBody: string };
/** `record`: the id of what was made or found, null when there is none to name; undefined when nothing was done. */
export type SignedWork = { answer: Response; record?: string | null };

/** Answers a request whose signature was checked. `repeat` answers one that was done before, with the record it made then. */
export async function answerSignedOnce(signed: SignedRequest, work: () => Promise<SignedWork>, repeat: (record: string | null) => Response | Promise<Response>): Promise<Response> {
  // What was signed, and not the signature: in capital letters it would be another text, and after a change of the
  // secret two signatures are right. Leads and case messages have one secret, so they share `kind`.
  const nonce = createHash("sha256").update([signed.kind, signed.tenantId, signed.timestamp, signed.rawBody].join("\n")).digest("hex");
  const open = `open:${randomUUID()}`;
  const mine = await queryOneAsSystem<{ id: string }>(
    `insert into "TelephonyWebhookNonce" as n (id, "tenantId", provider, nonce) values ($1, $2, 'inbound', $3)
     on conflict (provider, nonce) do update set id = excluded.id, "createdAt" = now()
       where n.id like 'open:%' and n."createdAt" < now() - make_interval(secs => $4)
     returning id`,
    [open, signed.tenantId, nonce, UNFINISHED_SECONDS],
  );
  if (!mine) {
    const earlier = await queryOneAsSystem<{ id: string }>(`select id from "TelephonyWebhookNonce" where provider = 'inbound' and nonce = $1`, [nonce]);
    if (earlier?.id.startsWith("done:")) return repeat(earlier.id.split(":")[2] || null);
    // Still being worked on, or that failed just now. It can't be called done: the first try may yet fail.
    return stillWorking();
  }
  const forget = () => executeAsSystem(`delete from "TelephonyWebhookNonce" where id = $1`, [open]).catch(() => undefined);
  let done: SignedWork;
  try {
    done = await work();
  } catch (error) {
    await forget();
    throw error;
  }
  if (done.record === undefined) await forget();
  // If this can't be written the sender still gets its answer; a copy is held off for two minutes then.
  else await executeAsSystem(`update "TelephonyWebhookNonce" set id = $2 where id = $1`, [open, `done:${randomUUID()}:${done.record ?? ""}`]).catch(() => undefined);
  return done.answer;
}

/** The answer while an earlier copy is being worked on: senders try again after a 503. */
export function stillWorking() {
  return NextResponse.json({ message: "This request is still being processed. Send it again in a few seconds." }, { status: 503, headers: { "Retry-After": "5" } });
}
