// The run of an agent through a call campaign whose calls start by themselves, or whose next person opens by itself
// (docs/crm/FIRST_CONTACT_PLAN.md, decision 6). Client-safe: the words and shapes the page and the server share, and the
// run's steps without the page, so that they can be tested. What may be dialled is decided by the server at every step
// (src/lib/server/campaign-dialler.ts); this decides only when the page asks.

export const DIALLER_MODES = ["MANUAL", "AUTO", "PREVIEW"] as const;
export type DiallerMode = (typeof DIALLER_MODES)[number];
/** Seconds between two calls. */
export const DIALLER_PAUSE = { least: 0, most: 300, start: 10 } as const;
export const DIALLER_LABELS: Record<DiallerMode, string> = {
  MANUAL: "One at a time, with Get next call",
  AUTO: "The next call starts by itself",
  PREVIEW: "The next person opens, the agent presses Call",
};

/** Whether this workspace's phone system starts calls: yes, it is switched off, or there is none that can. */
export type PhoneSystem = "DIALS" | "OFF" | "NONE";

export type RunMember = { id: string; leadId: string | null; opportunityId: string | null; attempts: number };
/** `record` is null for somebody this agent can't open: they are called without showing the number. */
export type RunPerson<R = unknown> = { member: RunMember; record: R | null };
export type RunCall = { callLogId: string | null; /** The agent dials with their own phone. */ byHand: boolean; /** The phone system may never say that the call ended. */ canSayOver: boolean; /** This workspace has outcomes to save. */ outcomes: boolean };
export type Skipped = { name: string | null; words: string };

export type RunRequest =
  | { do: "START" | "NEXT" | "OVER" | "STOP" }
  | { do: "LOOK"; without?: boolean }
  | { do: "CALL"; memberId: string };
export type RunAnswer<R = unknown> = { skipped?: Skipped[] } & (
  /** Nothing is in the way of the next one. */
  | { is: "READY"; mode: "AUTO" | "PREVIEW" }
  /** The next person's details; nobody has been called. */
  | { is: "OPEN"; person: RunPerson<R> }
  | { is: "CALLING"; person: RunPerson<R>; call: RunCall }
  /** Not now, but the run goes on. */
  | { is: "WAIT"; why: "OFFLINE" | "ON_CALL" | "ASKED" | "BUSY"; words: string }
  /** The first ones couldn't be called: ask again. */
  | { is: "SKIPPED" }
  /** The phone system didn't start the call. */
  | { is: "FAILED"; words: string }
  | { is: "OVER" } | { is: "STILL_ON"; words: string }
  | { is: "END"; words: string } | { is: "STOPPED" }
);

export type RunState<R = unknown> = {
  /**
   * OFF: nothing happens before Start. ASKING: the server is asked for the next step. OPEN: somebody's details are open.
   * ON_CALL. OUTCOME: the call is over and its outcome isn't saved. PAUSE: the countdown. WAITING: something is in the way.
   */
  phase: "OFF" | "ASKING" | "OPEN" | "ON_CALL" | "OUTCOME" | "PAUSE" | "WAITING";
  run: string | null;
  /** The question to send now; `turn` tells a late answer from the one that is awaited. */
  ask: { turn: number; what: RunRequest } | null;
  turn: number;
  mode: "AUTO" | "PREVIEW";
  pause: number;
  person: RunPerson<R> | null;
  call: RunCall | null;
  callStatus: string | null;
  /** The outcome was saved while the call was still on. */
  saved: boolean;
  /** Pause was pressed during a call: the run ends after it. */
  stopping: boolean;
  /** When the countdown ends, or when to look again. */
  at: number;
  waitingSince: number;
  waitingForCall: boolean;
  /** Another call of this agent is on, or its outcome window is open, on this page. */
  blocked: boolean;
  failures: number;
  words: string | null;
  skipped: Skipped[];
};

export type RunEvent<R = unknown> =
  | { type: "START"; run: string; mode: "AUTO" | "PREVIEW"; pause: number }
  | { type: "PAUSE" }
  | { type: "LEFT" }
  | { type: "TICK"; now: number }
  | { type: "BLOCKED"; blocked: boolean }
  | { type: "ANSWER"; turn: number; now: number; answer: RunAnswer<R> }
  /** No answer came: the call may have started or not, so the server is asked again. */
  | { type: "NO_ANSWER"; turn: number; now: number; words: string }
  | { type: "CALL" } | { type: "CALL_NOW" } | { type: "NEXT" } | { type: "SAY_OVER" }
  | { type: "CALL_STATUS"; status: string }
  | { type: "CALL_ENDED"; status: string | null; now: number }
  | { type: "OUTCOME_SAVED"; now: number; words?: string }
  | { type: "WITHOUT_OUTCOME" };

export const MOST_FAILURES = 3;
const LOOK_EVERY = 5_000;
/** After a call that didn't start, however short the pause is. */
const AFTER_FAILURE = 10;
/** A countdown that ended long ago: the computer slept. Nobody may be there. */
const SLEPT = 120_000;
const LONGEST_WAIT = 15 * 60_000;
const SKIPPED_SHOWN = 5;

export const newRun = <R>(): RunState<R> => ({
  phase: "OFF", run: null, ask: null, turn: 0, mode: "AUTO", pause: DIALLER_PAUSE.start, person: null, call: null, callStatus: null, saved: false, stopping: false,
  at: 0, waitingSince: 0, waitingForCall: false, blocked: false, failures: 0, words: null, skipped: [],
});

export const runIsOn = (state: Pick<RunState, "phase">) => state.phase !== "OFF";
export const secondsToGo = (state: Pick<RunState, "at">, now: number) => Math.max(0, Math.ceil((state.at - now) / 1000));

type State<R> = RunState<R>;
const BLOCKED_WORDS = "Finish your other call and its outcome first. Then the calls go on.";
const FAILED_OFTEN = `The phone system couldn't put through ${MOST_FAILURES} calls in a row, so the calls have stopped. Try again in a few minutes, or tell your admin.`;

const ask = <R>(state: State<R>, what: RunRequest, change: Partial<State<R>> = {}): State<R> => ({ ...state, ...change, turn: state.turn + 1, ask: { turn: state.turn + 1, what } });
const nobody = { person: null, call: null, callStatus: null, saved: false } as const;
/** Ends the run here and tells the server, so that a call opened but not made goes back into the campaign. */
const stop = <R>(state: State<R>, words: string | null): State<R> => ask({ ...state, ...nobody }, { do: "STOP" }, { phase: "OFF", stopping: false, words });
const wait = <R>(state: State<R>, now: number, words: string, forCall: boolean): State<R> =>
  state.stopping ? stop(state, null) : { ...state, ...nobody, ask: null, phase: "WAITING", words, at: now + LOOK_EVERY, waitingForCall: forCall, waitingSince: state.phase === "WAITING" ? state.waitingSince : now };
const next = <R>(state: State<R>, now: number): State<R> => (state.blocked ? wait(state, now, BLOCKED_WORDS, true) : ask(state, { do: "NEXT" }, { ...nobody, phase: "ASKING", words: null }));

/** This call is finished and nothing is owed for it. */
function goOn<R>(state: State<R>, now: number, words: string | null = null): State<R> {
  if (state.failures >= MOST_FAILURES) return stop(state, FAILED_OFTEN);
  if (state.stopping) return stop(state, words);
  if (state.mode === "PREVIEW") { const after = next(state, now); return { ...after, words: after.words ?? words }; }
  return { ...state, ...nobody, ask: null, phase: "PAUSE", at: now + state.pause * 1000, words };
}

function answered<R>(state: State<R>, answer: RunAnswer<R>, now: number): State<R> {
  const asked = state.ask!.what, was = state.phase;
  state = { ...state, ask: null, skipped: answer.skipped?.length ? [...answer.skipped, ...state.skipped].slice(0, SKIPPED_SHOWN) : state.skipped };
  switch (answer.is) {
    case "READY": {
      const ready = { ...state, mode: answer.mode };
      // Straight after Start the first call begins; after anything else there is a pause again.
      return asked.do === "START" && !state.stopping ? next(ready, now) : goOn(ready, now);
    }
    case "OPEN":
      return state.stopping ? stop(state, null) : { ...state, ...nobody, phase: "OPEN", person: answer.person };
    case "CALLING":
      return { ...state, person: answer.person, call: answer.call, callStatus: null, saved: false, words: null, phase: answer.call.byHand || !answer.call.callLogId ? "OUTCOME" : "ON_CALL" };
    case "WAIT":
      // The details stay open: the agent presses Call again.
      return asked.do === "CALL" && !state.stopping ? { ...state, phase: "OPEN", words: answer.words } : wait(state, now, answer.words, answer.why === "ON_CALL");
    case "SKIPPED":
      return state.stopping ? stop(state, null) : next(state, now);
    case "FAILED": {
      const failures = state.failures + 1;
      if (failures >= MOST_FAILURES) return stop({ ...state, failures }, FAILED_OFTEN);
      if (state.stopping) return stop({ ...state, failures }, answer.words);
      if (asked.do === "CALL") return { ...state, failures, phase: "OPEN", words: answer.words };
      return { ...state, ...nobody, failures, phase: "PAUSE", at: now + Math.max(state.pause, AFTER_FAILURE) * 1000, words: answer.words };
    }
    case "OVER": return was === "ON_CALL" ? ended(state, null, now) : state;
    case "STILL_ON": return { ...state, words: answer.words };
    case "END": return { ...state, ...nobody, phase: "OFF", stopping: false, words: answer.words };
    case "STOPPED": return state;
  }
}

function ended<R>(state: State<R>, status: string | null, now: number): State<R> {
  const after = { ...state, ask: null, words: null, callStatus: status, failures: status === "failed" ? state.failures + 1 : status ? 0 : state.failures };
  if (after.saved) return goOn(after, now);
  return after.call?.outcomes === false ? ask(after, { do: "LOOK", without: true }, { phase: "ASKING" }) : { ...after, phase: "OUTCOME" };
}

export function runStep<R>(state: RunState<R>, event: RunEvent<R>): RunState<R> {
  switch (event.type) {
    case "START":
      return state.phase === "OFF" ? ask({ ...newRun<R>(), turn: state.turn, blocked: state.blocked }, { do: "START" }, { phase: "ASKING", run: event.run, mode: event.mode, pause: event.pause }) : state;
    case "PAUSE":
      if (state.phase === "OFF" || state.stopping) return state;
      // A call that is on, or about to be, is finished first.
      return ["ON_CALL", "OUTCOME", "ASKING"].includes(state.phase) ? { ...state, stopping: true } : stop(state, null);
    case "LEFT":
      return state.phase === "OFF" ? state : stop(state, "The calls stopped because the page was left.");
    case "BLOCKED":
      return state.blocked === event.blocked ? state : { ...state, blocked: event.blocked };
    case "TICK":
      if (state.ask || (state.phase !== "PAUSE" && state.phase !== "WAITING")) return state;
      if (state.phase === "PAUSE") {
        if (event.now < state.at) return state;
        return event.now - state.at > SLEPT ? stop(state, "This computer was asleep, so the calls stopped. Start again when you're ready.") : next(state, event.now);
      }
      if (!state.waitingForCall && event.now - state.waitingSince > LONGEST_WAIT) return stop(state, "The calls stopped after 15 minutes of waiting. Start again when you're ready.");
      return state.blocked || event.now < state.at ? state : ask(state, { do: "LOOK" });
    case "ANSWER":
      return state.ask?.turn === event.turn ? answered(state, event.answer, event.now) : state;
    case "NO_ANSWER":
      if (state.ask?.turn !== event.turn) return state;
      if (state.phase === "OFF") return { ...state, ask: null };
      // During a call only "the call has ended" is asked.
      if (state.phase === "ON_CALL") return { ...state, ask: null, words: event.words };
      return state.ask.what.do === "START" ? { ...state, ask: null, phase: "OFF", stopping: false, words: event.words } : { ...wait({ ...state, stopping: false }, event.now, event.words, false), stopping: state.stopping };
    case "CALL":
      return state.phase === "OPEN" && state.person && !state.ask ? (state.blocked ? { ...state, words: BLOCKED_WORDS } : ask(state, { do: "CALL", memberId: state.person.member.id }, { phase: "ASKING", words: null })) : state;
    case "CALL_NOW":
      return state.phase === "PAUSE" ? next(state, state.at) : state;
    case "NEXT":
      return state.phase === "OPEN" && !state.ask ? ask(state, { do: "NEXT" }, { ...nobody, phase: "ASKING", words: null }) : state;
    case "SAY_OVER":
      return state.phase === "ON_CALL" && !state.ask ? ask(state, { do: "OVER" }, { words: null }) : state;
    case "CALL_STATUS":
      return state.phase === "ON_CALL" && state.callStatus !== event.status ? { ...state, callStatus: event.status } : state;
    case "CALL_ENDED":
      return state.phase === "ON_CALL" ? ended(state, event.status, event.now) : state;
    case "OUTCOME_SAVED":
      if (state.phase === "ON_CALL") return { ...state, saved: true };
      return state.phase === "OUTCOME" ? goOn(state, event.now, event.words ?? null) : state;
    case "WITHOUT_OUTCOME":
      return state.phase === "OUTCOME" && !state.ask ? ask(state, { do: "LOOK", without: true }, { phase: "ASKING" }) : state;
  }
}
