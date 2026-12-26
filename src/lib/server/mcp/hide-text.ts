import { HIDDEN_EMAIL, HIDDEN_NUMBER } from "@/lib/server/record-privacy";

// Phone numbers and email addresses inside text that goes to an AI app (decision 4). Stricter than the
// CRM's own rule (record-privacy.ts), which must leave codes in providers' messages whole: here any ten
// digits with short gaps between them count, however they are written. Better a hidden order number than
// a phone number that got out.

// Characters nobody sees, which would split a number for the rule and not for the reader.
const INVISIBLE = /[\u00AD\u034F\u061C\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F\uFEFF]/g;
const NOT_PLAIN = /[^\x00-\x7F]|\s{4}/;
const WIDE_GAP = /\s{4,}/g;

// Never part of a phone number: a record's id, a moment as computers write it, a record number that starts
// with letters and a year (the CRM's own application numbers: APP-2026-000123).
const CODE = new RegExp(
  "(" + [
    String.raw`(?<![\w-])[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?![\w-])`,
    String.raw`(?<![\d+])(?:19|20)\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T[0-2]\d:[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?(?:Z|[+-]\d\d:?\d\d)?(?!\d)`,
    String.raw`(?<![\w-])[A-Z]{2,10}-(?:19|20)\d\d(?:-\d\d)?-\d{3,8}(?![\w-])`,
  ].join("|") + ")", "g");

// Ten digits or more with short gaps between them.
const RUN = /[+(]{0,2}\d(?:[^\p{L}\d]{0,5}\d){9,}/gu;
// Inside a run: a date or a time of day.
const DATE_OR_TIME = new RegExp([
  String.raw`(?<!\d)(?:19|20)\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?!\d)`,
  String.raw`(?<!\d)(?:0?[1-9]|[12]\d|3[01])[-./](?:0?[1-9]|1[0-2])[-./](?:19|20)\d\d(?!\d)`,
  String.raw`(?<!\d|\d[-./])(?:0?[1-9]|[12]\d|3[01])[-./](?:0?[1-9]|1[0-2])[-./]\d\d(?!\d|[-./]\d)`,
  String.raw`(?<![\d:])(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?(?:[+-](?:0\d|1[0-4]):?[0-5]\d)?(?![\d:])`,
].join("|"), "g");
// A mobile number of this country, with or without what is dialled before it.
const MOBILE = /^(?:(?:00)?91|0)?[6-9]\d{9}$/;

// Years and amounts, one or several ("1,39,500 - 1,44,000", "2024-25, 2025-26", "1,23,45,678.00").
const FIGURE = String.raw`(?:(?:19|20)\d\d(?:-\d\d)?|\d{1,2}(?:,\d\d){0,4},\d{3}|\d{1,3}(?:,\d{3}){1,3})(?:\.\d\d)?`;
const FIGURES = new RegExp(String.raw`^\(?${FIGURE}(?:[^\p{L}\d]{1,5}${FIGURE})*$`, "u");
// After a currency sign also without commas: "Rs 50000 - 100000".
const MONEY_BEFORE = /(?:[₹$]|(?<![a-z])(?:rs|inr|fees?)[.:]{0,2})\s{0,2}$/i;
const PLAIN_AMOUNTS = /^\d{3,8}(?:\s?[-–—/+]\s?\d{3,8})+$/;

// One amount as the CRM writes it, straight after the rupee sign: a total of ten digits ("₹6,54,32,10,987")
// is no phone number, however it begins.
const RUPEES = /^\d{1,2}(?:,\d\d)*,\d{3}(?:\.\d\d)?$/;

function isFigures(text: string, before: string) {
  if (before.endsWith("₹") && RUPEES.test(text)) return true;
  if (!FIGURES.test(text) && !(PLAIN_AMOUNTS.test(text) && MONEY_BEFORE.test(before))) return false;
  // "98,111 22,233" is a number in disguise; fees that happen to have its digits end in noughts.
  return !MOBILE.test(text.replace(/\D/g, "")) || (text.replace(/\.\d\d(?!\d)/g, "").match(/\d[\d,]*/g) ?? []).every((figure) => figure.endsWith("00"));
}

type Piece = { start: number; end: number; digits: string; moment: boolean; hidden: boolean };

/** One run of digits: what in it is a date, a time or an amount stays, unless it makes a phone number together with the digits next to it. */
function hideInRun(run: string, before: string) {
  const pieces: Piece[] = [];
  const add = (start: number, end: number, moment: boolean) => pieces.push({ start, end, digits: run.slice(start, end).replace(/\D/g, ""), moment, hidden: false });
  const addLoose = (from: number, to: number) => { for (const group of run.slice(from, to).matchAll(/\d+/g)) add(from + group.index, from + group.index + group[0].length, false); };
  let at = 0;
  for (const moment of run.matchAll(DATE_OR_TIME)) {
    addLoose(at, moment.index);
    at = moment.index + moment[0].length;
    add(moment.index, at, true);
  }
  addLoose(at, run.length);
  const hide = (from: number, to: number) => { for (let index = from; index <= to; index++) pieces[index].hidden = true; };

  for (let from = 0; from < pieces.length; from++) {
    // Between two dates: ten digits are a number, whatever they look like.
    if (!pieces[from].moment && (from === 0 || pieces[from - 1].moment)) {
      let to = from;
      while (to + 1 < pieces.length && !pieces[to + 1].moment) to++;
      const count = pieces.slice(from, to + 1).reduce((sum, piece) => sum + piece.digits.length, 0);
      if (count >= 10 && !isFigures(run.slice(pieces[from].start, pieces[to].end), before + run.slice(0, pieces[from].start))) hide(from, to);
    }
    // Together with a date or time: "98-11-12-2033".
    let digits = "";
    let loose = false;
    let moment = false;
    for (let to = from; to < pieces.length && digits.length < 15; to++) {
      digits += pieces[to].digits;
      if (pieces[to].moment) moment = true; else loose = true;
      if (loose && moment && (MOBILE.test(digits) || (from === 0 && run.startsWith("+") && digits.length >= 10 && digits.length <= 15))) hide(from, to);
    }
  }
  if (!pieces.some((piece) => piece.hidden)) return run;
  let shown = "";
  at = 0;
  pieces.forEach((piece, index) => {
    if (!piece.hidden) return;
    if (!pieces[index - 1]?.hidden) shown += (index ? run.slice(at, piece.start) : "") + HIDDEN_NUMBER;
    at = piece.end;
  });
  return shown + run.slice(at);
}

// Every part has an end: text of any length is read in one go.
const NAME = String.raw`[\p{L}\p{M}\p{N}_.+-]{1,64}`;
const WORD = String.raw`[\p{L}\p{M}\p{N}_-]{1,63}`;
const AT = String.raw`(?:@|\s?[\[({<]\s?at\s?[\])}>]\s?)`;
const DOT = String.raw`(?:\.|\s?[\[({<]\s?dot\s?[\])}>]\s?|\s{1,3}dot\s{1,3})`;
const EMAIL = new RegExp([
  String.raw`${NAME}${AT}${WORD}(?:${DOT}${WORD}){0,8}`,
  String.raw`${NAME}\s?@\s?${WORD}(?:${DOT}${WORD}){0,8}${DOT}\p{L}{2,63}`,
  String.raw`${NAME}\s{1,3}at\s{1,3}${WORD}\s{1,3}dot\s{1,3}\p{L}{2,63}`,
  // "asha at gmail.com": only with a mail service's name, for "apply at example.com" is no address.
  String.raw`${NAME}\s{0,3}(?:@|(?<=\s)at(?=\s))\s{0,3}(?:(?:gmail|googlemail|ymail|hotmail|rediffmail|protonmail)(?:\.\p{L}{2,10}){0,2}|(?:yahoo|outlook|live|msn|icloud|rediff|proton|zoho|aol)(?:\.\p{L}{2,10}){1,2})(?![\p{L}\p{N}])`,
].join("|"), "giu");

/** Digits of other scripts and full-width signs as plain ones, without the characters nobody sees and without wide gaps. */
function plain(text: string) {
  return text.normalize("NFKC").replace(INVISIBLE, "").replace(WIDE_GAP, (gap) => (gap.includes("\n") ? "\n\n" : " ")).replace(/\p{Nd}/gu, (digit) => {
    if (digit <= "9") return digit;
    // Every script has its ten digits in a row, from zero.
    let value = 0;
    for (let code = digit.codePointAt(0)! - 1; /\p{Nd}/u.test(String.fromCodePoint(code)); code--) value++;
    return String(value % 10);
  });
}

function hide(text: string, rules: { phone: boolean; email: boolean }) {
  const withoutEmails = rules.email ? text.replace(EMAIL, HIDDEN_EMAIL) : text;
  if (!rules.phone) return withoutEmails;
  return withoutEmails.split(CODE).map((part, index) => (index % 2 ? part : part.replace(RUN, (run, at: number) => hideInRun(run, part.slice(Math.max(0, at - 10), at))))).join("");
}

export function hideContactsStrictly(text: string, rules: { phone: boolean; email: boolean }): string {
  if (!rules.phone && !rules.email) return text;
  if (NOT_PLAIN.test(text)) {
    // The text itself is changed only when something had to be hidden in it.
    const read = plain(text);
    const hidden = hide(read, rules);
    return hidden === read ? text : hidden;
  }
  return hide(text, rules);
}
