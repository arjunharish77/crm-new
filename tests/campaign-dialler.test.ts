import { describe, expect, it } from "vitest";
import { MOST_FAILURES, newRun, runStep, secondsToGo, type RunAnswer, type RunEvent, type RunState } from "@/lib/campaign-dialler";

// The steps of an agent's run through a call campaign (docs/crm/FIRST_CONTACT_PLAN.md, decision 6), without a page.
// What the server decides at each step: scripts/campaign-dialler-smoke.ts.

const T = 1_000_000;
const person = (id: string) => ({ member: { id, leadId: `lead-${id}`, opportunityId: null, attempts: 1 }, record: null });
const calling = (id: string, call: object = {}): RunAnswer => ({ is: "CALLING", person: person(id), call: { callLogId: `log-${id}`, byHand: false, canSayOver: true, outcomes: true, ...call } });
const run = (state: RunState, ...events: RunEvent[]) => events.reduce((now, event) => runStep(now, event), state);
const answer = (state: RunState, what: RunAnswer, now = T) => runStep(state, { type: "ANSWER", turn: state.ask!.turn, now, answer: what });
const start = (mode: "AUTO" | "PREVIEW" = "AUTO", pause = 10) => run(newRun(), { type: "START", run: "run-1", mode, pause });
const onCall = (pause = 10) => answer(answer(start("AUTO", pause), { is: "READY", mode: "AUTO" }), calling("a"));
const countdown = (pause = 10) => run(onCall(pause), { type: "CALL_ENDED", status: "completed", now: T }, { type: "OUTCOME_SAVED", now: T });

describe("a run through a call campaign", () => {
  it("asks for nothing before Start, whatever happens", () => {
    const state = run(newRun(), { type: "TICK", now: T }, { type: "CALL_NOW" }, { type: "CALL" }, { type: "NEXT" }, { type: "OUTCOME_SAVED", now: T }, { type: "PAUSE" }, { type: "BLOCKED", blocked: true }, { type: "BLOCKED", blocked: false });
    expect(state).toMatchObject({ phase: "OFF", ask: null });
  });

  it("starts, calls, waits for the outcome, counts down and calls again", () => {
    let state = start();
    expect(state.ask!.what).toEqual({ do: "START" });
    state = answer(state, { is: "READY", mode: "AUTO" });
    expect(state).toMatchObject({ phase: "ASKING", ask: { what: { do: "NEXT" } } });
    state = answer(state, calling("a"));
    expect(state).toMatchObject({ phase: "ON_CALL", ask: null, person: { member: { id: "a" } } });
    state = run(state, { type: "CALL_ENDED", status: "completed", now: T });
    expect(state).toMatchObject({ phase: "OUTCOME", ask: null });
    // However long the outcome takes, nothing starts.
    expect(run(state, { type: "TICK", now: T + 3_600_000 })).toBe(state);
    state = run(state, { type: "OUTCOME_SAVED", now: T });
    expect(state).toMatchObject({ phase: "PAUSE", ask: null, person: null });
    expect(secondsToGo(state, T + 2_500)).toBe(8);
    expect(run(state, { type: "TICK", now: T + 9_999 }).ask).toBeNull();
    expect(run(state, { type: "TICK", now: T + 10_000 })).toMatchObject({ phase: "ASKING", ask: { what: { do: "NEXT" } } });
    expect(run(state, { type: "CALL_NOW" })).toMatchObject({ phase: "ASKING", ask: { what: { do: "NEXT" } } });
  });

  it("asks once per countdown, and a late answer to an old question changes nothing", () => {
    const asked = run(countdown(), { type: "TICK", now: T + 10_000 });
    expect(run(asked, { type: "TICK", now: T + 10_500 }, { type: "CALL_NOW" })).toBe(asked);
    const stopped = run(countdown(), { type: "PAUSE" });
    expect(runStep(stopped, { type: "ANSWER", turn: asked.ask!.turn - 1, now: T, answer: calling("b") })).toBe(stopped);
  });

  it("an outcome saved during the call waits for its end", () => {
    const saved = run(onCall(), { type: "OUTCOME_SAVED", now: T });
    expect(saved).toMatchObject({ phase: "ON_CALL", saved: true, ask: null });
    expect(run(saved, { type: "CALL_ENDED", status: "completed", now: T + 5_000 })).toMatchObject({ phase: "PAUSE", at: T + 15_000 });
  });

  it("goes on without an outcome only when the agent says so, or when there are none to save", () => {
    const over = run(onCall(), { type: "CALL_ENDED", status: "no-answer", now: T }), without = run(over, { type: "WITHOUT_OUTCOME" });
    expect(without.ask!.what).toEqual({ do: "LOOK", without: true });
    expect(answer(without, { is: "READY", mode: "AUTO" })).toMatchObject({ phase: "PAUSE", at: T + 10_000 });
    const none = run(answer(answer(start(), { is: "READY", mode: "AUTO" }), calling("a", { outcomes: false })), { type: "CALL_ENDED", status: "completed", now: T });
    expect(none.ask!.what).toEqual({ do: "LOOK", without: true });
  });

  it("Pause ends a countdown at once, and a call that is on is finished first", () => {
    expect(run(countdown(), { type: "PAUSE" })).toMatchObject({ phase: "OFF", ask: { what: { do: "STOP" } } });
    const last = run(onCall(), { type: "PAUSE" });
    expect(last).toMatchObject({ phase: "ON_CALL", stopping: true });
    expect(run(last, { type: "CALL_ENDED", status: "completed", now: T }, { type: "OUTCOME_SAVED", now: T })).toMatchObject({ phase: "OFF", ask: { what: { do: "STOP" } } });
    // Pressed while a call was being started: that call is made, and it is the last.
    const starting = run(answer(start(), { is: "READY", mode: "AUTO" }), { type: "PAUSE" });
    expect(answer(starting, calling("a"))).toMatchObject({ phase: "ON_CALL", stopping: true });
    expect(answer(starting, { is: "SKIPPED" })).toMatchObject({ phase: "OFF" });
  });

  it("waits while something is in the way, looks again, and then counts down anew", () => {
    let state = answer(run(countdown(), { type: "TICK", now: T + 10_000 }), { is: "WAIT", why: "ASKED", words: "Answer that first." }, T + 10_000);
    expect(state).toMatchObject({ phase: "WAITING", words: "Answer that first.", ask: null });
    expect(run(state, { type: "TICK", now: T + 12_000 }).ask).toBeNull();
    state = run(state, { type: "TICK", now: T + 15_000 });
    expect(state).toMatchObject({ phase: "WAITING", ask: { what: { do: "LOOK" } } });
    expect(answer(state, { is: "READY", mode: "AUTO" }, T + 15_000)).toMatchObject({ phase: "PAUSE", at: T + 25_000 });
  });

  it("another call's outcome window holds the next call back, also Call now", () => {
    const blocked = run(countdown(), { type: "BLOCKED", blocked: true });
    expect(run(blocked, { type: "TICK", now: T + 10_000 })).toMatchObject({ phase: "WAITING", ask: null });
    const held = run(blocked, { type: "CALL_NOW" }, { type: "TICK", now: T + 60_000 });
    expect(held).toMatchObject({ phase: "WAITING", ask: null });
    expect(run(held, { type: "BLOCKED", blocked: false }, { type: "TICK", now: T + 61_000 }).ask!.what).toEqual({ do: "LOOK" });
  });

  it("stops after long waiting, but not while the agent is on a call", () => {
    const waiting = (why: "OFFLINE" | "ON_CALL") => answer(start(), { is: "WAIT", why, words: "x" });
    expect(run(waiting("OFFLINE"), { type: "TICK", now: T + 16 * 60_000 })).toMatchObject({ phase: "OFF" });
    expect(run(waiting("ON_CALL"), { type: "TICK", now: T + 16 * 60_000 })).toMatchObject({ phase: "WAITING" });
  });

  it("doesn't call when the computer wakes up long after the countdown", () => {
    expect(run(countdown(), { type: "TICK", now: T + 3_600_000 })).toMatchObject({ phase: "OFF", words: expect.stringMatching(/asleep/) });
  });

  it("goes on with those behind people who can't be called, and says who was skipped", () => {
    const state = answer(run(countdown(), { type: "CALL_NOW" }), { is: "SKIPPED", skipped: [{ name: "Asha", words: "There is no phone number." }] });
    expect(state).toMatchObject({ phase: "ASKING", ask: { what: { do: "NEXT" } }, skipped: [{ name: "Asha" }], failures: 0 });
  });

  it("stops after several failures of the phone system in a row, and a call that went through starts the count again", () => {
    let state = run(countdown(0), { type: "CALL_NOW" });
    for (let turn = 1; turn < MOST_FAILURES; turn++) {
      state = answer(state, { is: "FAILED", words: "The phone system didn't start the call." });
      expect(state).toMatchObject({ phase: "PAUSE", failures: turn, at: T + 10_000 });
      state = run(state, { type: "CALL_NOW" });
    }
    expect(answer(state, { is: "FAILED", words: "x" })).toMatchObject({ phase: "OFF", words: expect.stringMatching(/3 calls in a row/), ask: { what: { do: "STOP" } } });
    expect(run(answer(state, calling("b")), { type: "CALL_ENDED", status: "no-answer", now: T })).toMatchObject({ phase: "OUTCOME", failures: 0 });
    // Started, but never put through: that is the phone system too. The outcome is still asked for first.
    const third = run(answer(state, calling("b")), { type: "CALL_ENDED", status: "failed", now: T });
    expect(third).toMatchObject({ phase: "OUTCOME", failures: MOST_FAILURES });
    expect(run(third, { type: "OUTCOME_SAVED", now: T })).toMatchObject({ phase: "OFF" });
  });

  it("after no answer from the server it asks whether a call has started, and never dials blindly", () => {
    const asked = run(countdown(), { type: "CALL_NOW" });
    const lost = runStep(asked, { type: "NO_ANSWER", turn: asked.ask!.turn, now: T, words: "No connection." });
    expect(lost).toMatchObject({ phase: "WAITING", ask: null });
    const looked = run(lost, { type: "TICK", now: T + 5_000 });
    expect(looked.ask!.what).toEqual({ do: "LOOK" });
    expect(answer(looked, calling("a"))).toMatchObject({ phase: "ON_CALL" });
    const first = start();
    expect(runStep(first, { type: "NO_ANSWER", turn: first.ask!.turn, now: T, words: "No connection." })).toMatchObject({ phase: "OFF", words: "No connection." });
  });

  it("opens the next person without calling in PREVIEW, also when AUTO has no phone system", () => {
    // The server says how it is now, whatever the page thought.
    let state = answer(answer(start("AUTO"), { is: "READY", mode: "PREVIEW" }), { is: "OPEN", person: person("a") });
    expect(run(state, { type: "TICK", now: T + 3_600_000 })).toBe(state);
    expect(run(state, { type: "NEXT" }).ask!.what).toEqual({ do: "NEXT" });
    state = run(state, { type: "CALL" });
    expect(state).toMatchObject({ phase: "ASKING", person: { member: { id: "a" } }, ask: { what: { do: "CALL", memberId: "a" } } });
    expect(answer(state, { is: "WAIT", why: "OFFLINE", words: "Set yourself Online." })).toMatchObject({ phase: "OPEN", person: { member: { id: "a" } }, words: "Set yourself Online." });
    expect(answer(state, { is: "FAILED", words: "x" })).toMatchObject({ phase: "OPEN", person: { member: { id: "a" } }, failures: 1 });
    const byHand = answer(state, calling("a", { byHand: true }));
    expect(byHand).toMatchObject({ phase: "OUTCOME" });
    expect(run(byHand, { type: "OUTCOME_SAVED", now: T })).toMatchObject({ phase: "ASKING", person: null, ask: { what: { do: "NEXT" } } });
  });

  it("the agent may say that the call has ended, and the server has the last word", () => {
    const said = run(onCall(), { type: "SAY_OVER" });
    expect(said).toMatchObject({ phase: "ON_CALL", ask: { what: { do: "OVER" } } });
    expect(answer(said, { is: "STILL_ON", words: "Hang up first." })).toMatchObject({ phase: "ON_CALL", words: "Hang up first." });
    expect(answer(said, { is: "OVER" })).toMatchObject({ phase: "OUTCOME" });
    // The phone system said it first.
    const ended = run(said, { type: "CALL_ENDED", status: "completed", now: T }, { type: "OUTCOME_SAVED", now: T });
    expect(runStep(ended, { type: "ANSWER", turn: said.ask!.turn, now: T, answer: { is: "OVER" } })).toBe(ended);
  });

  it("ends with the campaign's words, when the page is left, and can start again", () => {
    const over = answer(run(countdown(), { type: "CALL_NOW" }), { is: "END", words: "This campaign is paused." });
    expect(over).toMatchObject({ phase: "OFF", words: "This campaign is paused.", ask: null });
    expect(run(over, { type: "START", run: "run-2", mode: "AUTO", pause: 5 })).toMatchObject({ phase: "ASKING", run: "run-2", words: null, failures: 0 });
    expect(run(onCall(), { type: "LEFT" })).toMatchObject({ phase: "OFF", ask: { what: { do: "STOP" } } });
  });
});
