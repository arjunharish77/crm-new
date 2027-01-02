import { handOver, type HandedAnswers } from "@/lib/handed-answers";
import { loginPathFromHere } from "@/lib/safe-return-path";
import { START_UP_PATHS } from "@/lib/start-up-paths";
import type { User } from "@/types/auth";

// The start of a page of the CRM (FE-03, audit of January 2027): who is signed in, and what every page asks for, in one
// request that leaves while the page's own files are still on their way (start-up-script.ts). The pages stay ready-made
// files, the same for everybody, so they can be fetched ahead: nothing about the person is written into them.

// An answer nobody took in this time is asked for again.
const LONGEST_KEPT_MS = 60_000;

type Early = { at: number; response: Promise<Response> };
/** `signInAt`: nobody is signed in, and where they can sign in (the words there depend on why). */
type StartUpAnswer = { user: User; answers: HandedAnswers; signInAt?: undefined } | { user: null; signInAt: string };

function askedEarly(): Promise<Response> | null {
  const holder = window as { __startUp?: Early };
  const early = holder.__startUp;
  delete holder.__startUp;
  return early && Date.now() - early.at < LONGEST_KEPT_MS ? early.response : null;
}

/** Who is signed in, with the other answers; or nobody. Null: it couldn't be found out. */
export async function readStartUpAnswer(): Promise<StartUpAnswer | null> {
  try {
    const response = await (askedEarly() ?? fetch("/api/start-up", { credentials: "same-origin" }));
    // A workspace limited to approved networks says so on the sign-in page, as in api.ts.
    if (response.status === 401) return { user: null, signInAt: loginPathFromHere(response.headers.get("x-auth-reason") === "network" ? { network: "blocked" } : { expired: "true" }) };
    return response.ok ? await response.json() as StartUpAnswer : null;
  } catch {
    return null;
  }
}

/** The answers wait for the parts of the page that ask for them. Once it is known whose they are (session-cache-registry.ts). */
export const handOverStartUp = (answers: HandedAnswers) => handOver(Object.values(START_UP_PATHS), Promise.resolve(answers));
