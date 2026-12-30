import { visibleSteps, type Answers, type FormCondition } from "./forms";

// The way through a portal (docs/crm/PORTALS_2_PLAN.md, decision 13): where each person who started stands, and from
// that how many came to each point, went on from it, and wait there now. Pure: the server gives it one fact for each
// thing started (lib/server/portals/results.ts), with the steps of the form's version that person had.

export type ResultStep = { id: string; title: string; showIf?: FormCondition };
export type FormVersion = { key: string; formId: string; formName: string; /** Its number: the steps are put in the order of the newest. */ number: number; steps: ResultStep[] };
export type StartedFact = {
  version: string; lastStep: string | null; status: string; /** It was sent in, once at least. */ sent: boolean;
  /** Days since the last change. */ idle: number;
  /** A fee is asked for; one is paid; the form is still closed until a fee is paid. */ fee: boolean; paid: boolean; closedByFee: boolean;
  /** Only for a form with steps that not everybody gets. */ answers?: Answers | null;
};
export const OVER = ["WITHDRAWN", "CLOSED"];
export type PlaceKind = "FEE_FIRST" | "STEP" | "SEND" | "CONFIRM" | "PAY" | "OTHER" | "PAY_AFTER";
export type Place = { key: string; kind: PlaceKind; formId: string | null; stepId?: string };
/** One point of the way. `came` and `passed` are null where only what waits there now is known. */
export type ResultPoint = { key: string; kind: PlaceKind; formName: string | null; title: string | null; came: number | null; passed: number | null; lost: number | null; waiting: number; idleDays: number | null };
export type FunnelBar = { key: "STARTED" | "STEP" | "COMPLETE" | "SENT" | "PAID"; title: string | null; count: number };

type Shaped = { version: FormVersion; steps: ResultStep[]; at: number; complete: boolean; feeFirst: boolean };
function shape(fact: StartedFact, version: FormVersion): Shaped {
  const steps = fact.answers && version.steps.some((step) => step.showIf) ? (visibleSteps({ steps: version.steps.map((step) => ({ ...step, fields: [] })) }, fact.answers) as ResultStep[]) : version.steps;
  // Waiting for a yes or for a payment: the form itself is complete.
  const complete = fact.sent || fact.status === "WAITING_PAYMENT" || fact.status === "WAITING_CONFIRM";
  const order = version.steps.map((step) => step.id), last = fact.lastStep ? order.indexOf(fact.lastStep) : -1, next = steps.findIndex((step) => order.indexOf(step.id) > last);
  return { version, steps, at: complete || next < 0 ? steps.length : next, complete, feeFirst: fact.closedByFee && !complete && last < 0 };
}

/** Where something unfinished waits; null once it is sent in, withdrawn or closed. */
export function placeOf(fact: StartedFact, version: FormVersion): Place | null {
  if (fact.sent || OVER.includes(fact.status)) return null;
  const about = (key: string, kind: PlaceKind) => ({ key, kind, formId: version.formId });
  if (fact.status === "WAITING_PAYMENT") return about("PAY", "PAY");
  if (fact.status === "WAITING_CONFIRM") return about("CONFIRM", "CONFIRM");
  // A state this report doesn't know yet: it is counted, and nothing is said about a step.
  if (fact.status !== "IN_PROGRESS") return about("OTHER", "OTHER");
  const { steps, at, feeFirst } = shape(fact, version);
  if (feeFirst) return about("FEE_FIRST", "FEE_FIRST");
  return steps[at] ? { ...about(`${version.formId}:${steps[at].id}`, "STEP"), stepId: steps[at].id } : about("SEND", "SEND");
}

/** The steps of all versions of one form in one order: that of the newest, with a step only an older one has after the step it followed there. */
export function mergedSteps(versions: FormVersion[]): Array<{ id: string; title: string }> {
  const merged: Array<{ id: string; title: string }> = [];
  for (const version of [...versions].sort((a, b) => b.number - a.number)) version.steps.forEach((step, index) => {
    if (merged.some((known) => known.id === step.id)) return;
    const before = version.steps.slice(0, index).reverse().find((known) => merged.some((other) => other.id === known.id));
    merged.splice(before ? merged.findIndex((known) => known.id === before.id) + 1 : 0, 0, { id: step.id, title: step.title });
  });
  return merged;
}

const middle = (values: number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), half = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2;
};
const share = (part: number, whole: number) => (whole > 0 ? part / whole : null);

/** The bars and the points of what was started. Facts of a version that isn't given are left out. */
export function wayThrough(facts: StartedFact[], versions: FormVersion[]): { bars: FunnelBar[]; points: ResultPoint[] } {
  const byKey = new Map(versions.map((version) => [version.key, version]));
  const people = facts.flatMap((fact) => { const version = byKey.get(fact.version); return version ? [{ fact, ...shape(fact, version), place: placeOf(fact, version) }] : []; });
  const waits = new Map<string, number[]>();
  for (const { place, fact } of people) if (place) waits.set(place.key, [...(waits.get(place.key) ?? []), fact.idle]);
  const point = (key: string, kind: PlaceKind, title: string | null, formName: string | null, came: number | null, passed: number | null): ResultPoint =>
    ({ key, kind, title, formName, came, passed, lost: came === null || passed === null ? null : share(came - passed, came), waiting: waits.get(key)?.length ?? 0, idleDays: middle(waits.get(key) ?? []) });
  const forms = [...new Set(versions.map((version) => version.formId))].map((formId) => {
    const own = versions.filter((version) => version.formId === formId), newest = own.reduce((best, version) => (version.number > best.number ? version : best));
    return { formId, name: newest.formName, steps: mergedSteps(own), people: people.filter((one) => one.version.formId === formId) };
  }).filter((form) => form.people.length);
  const bars: FunnelBar[] = [{ key: "STARTED", title: null, count: people.length }], points: ResultPoint[] = [];
  const first = people.filter((one) => one.feeFirst).length;
  if (first) points.push(point("FEE_FIRST", "FEE_FIRST", null, null, null, null));
  for (const form of forms) {
    const order = new Map(form.steps.map((step, index) => [step.id, index]));
    form.steps.forEach((step, index) => {
      const had = form.people.flatMap((one) => { const at = one.steps.findIndex((own) => own.id === step.id); return at < 0 || one.feeFirst ? [] : [{ at, one }]; });
      points.push(point(`${form.formId}:${step.id}`, "STEP", step.title, forms.length > 1 ? form.name : null, had.filter(({ at, one }) => one.at >= at).length, had.filter(({ at, one }) => one.at > at).length));
      // Past this point: whoever waits at a later step, also when their version of the form didn't have this one.
      if (forms.length === 1) bars.push({ key: "STEP", title: step.title, count: form.people.filter((one) => !one.feeFirst && (one.at >= one.steps.length || (order.get(one.steps[one.at].id) ?? 0) > index)).length });
    });
  }
  const filled = people.filter((one) => one.at >= one.steps.length && !one.feeFirst).length, complete = people.filter((one) => one.complete).length, sent = people.filter((one) => one.fact.sent), asked = sent.filter((one) => one.fact.fee), paid = asked.filter((one) => one.fact.paid);
  points.push(point("SEND", "SEND", null, null, filled, complete));
  for (const [key, kind] of [["CONFIRM", "CONFIRM"], ["PAY", "PAY"], ["OTHER", "OTHER"]] as const) if (waits.has(key)) points.push(point(key, kind, null, null, null, null));
  if (asked.length) {
    const open = asked.filter((one) => !one.fact.paid && !OVER.includes(one.fact.status)).map((one) => one.fact.idle);
    points.push({ ...point("PAY_AFTER", "PAY_AFTER", null, null, asked.length, paid.length), waiting: open.length, idleDays: middle(open) });
  }
  if (complete > sent.length) bars.push({ key: "COMPLETE", title: null, count: complete });
  bars.push({ key: "SENT", title: null, count: sent.length });
  if (asked.length) bars.push({ key: "PAID", title: null, count: paid.length });
  return { bars, points };
}

export type ResultDay = { day: string; started: number; sent: number; paid: number; /** Not sent in yet at the end of the day. */ open: number };
const DAY_MS = 86_400_000;
/** Days into weeks (from Monday) or months when there are many of them, so that the line can be read. `open` is that of the last day. */
export function groupedDays(days: ResultDay[]): { by: "day" | "week" | "month"; rows: ResultDay[] } {
  const by = days.length > 400 ? "month" : days.length > 62 ? "week" : "day";
  if (by === "day") return { by, rows: days };
  const start = (day: string) => {
    if (by === "month") return `${day.slice(0, 7)}-01`;
    const at = new Date(`${day}T00:00:00Z`);
    return new Date(at.getTime() - ((at.getUTCDay() + 6) % 7) * DAY_MS).toISOString().slice(0, 10);
  };
  const rows: ResultDay[] = [];
  for (const day of days) {
    const key = start(day.day), known = rows.at(-1);
    if (known?.day === key) Object.assign(known, { started: known.started + day.started, sent: known.sent + day.sent, paid: known.paid + day.paid, open: day.open });
    else rows.push({ ...day, day: key });
  }
  return { by, rows };
}

/** What GET /portals/<id>/results and the ready-made report answer with. */
export type PortalResults = {
  reportKey: "portal_results";
  portal: { id: string; name: string } | null; words: { one: string; many: string };
  portals: Array<{ id: string; name: string }>; forms: Array<{ id: string; name: string }>; programmes: Array<{ id: string; name: string }>;
  /** Ways people came: `partner:<id>`, `source:<name>`. */ ways: Array<{ value: string; label: string }>;
  chosen: { form: string | null; programme: string | null; came: string | null };
  totals: { visits: number | null; signedUp: number | null; signedUpStarted: number | null; started: number; sent: number; paid: number; unfinished: number };
  bars: FunnelBar[]; points: ResultPoint[]; dayBy: "day" | "week" | "month"; days: ResultDay[];
  /** Who hasn't finished, newest change first: only for people who may open them. Null in a file and for an AI app. */
  unfinished: { rows: Array<{ id: string; number: number; person: string; about: string; place: { kind: PlaceKind; title: string | null }; idle: number; ownerName: string | null; partnerName: string | null }>; total: number; most: number } | null;
  generatedAt: string;
};
