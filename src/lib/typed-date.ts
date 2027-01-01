// One reader for a date as a person, a file or an outside system writes it (audit of January 2027, INT-17).
//
// The CRM shows and exports 5 January 2027 as 05/01/2027. Sent back in, that text used to go to
// `new Date(text)`, which reads it the American way: 1 May. So a file of Indian dates had its days 1 to 12
// stored with day and month swapped, and the other rows refused.
//
// Read, in this order, and nothing else:
//   1. the year first: 2027-01-05 (also 2027/01/05 and 2027.01.05);
//   2. the workspace's own date format: 05/01/2027 is 5 January where dates are shown day first
//      (also 05-01-2027 and 05.01.2027); a two-digit year only when the format itself shows one;
//   3. a month's name: 5 Jan 2027, 5 January 2027, Jan 5, 2027; also 5-Jan-27, as Excel writes a date into
//      a CSV file (the month's name leaves nothing to mix up; 00 to 49 is 20xx, 50 to 99 is 19xx).
// Each may be followed by a time (10:00, 10:00:30, 9:00 PM) and a time zone (Z, +05:30). A day that
// doesn't exist (31/02) and every other text are refused: nothing is guessed, and nothing is handed to
// `new Date(text)`. No server imports: the import preview in the browser reads dates with the same function.

/** How a workspace shows a day. Every workspace has this one today (General settings keeps no other). */
export const WORKSPACE_DATE_FORMAT = "dd/MM/yyyy";

export type TypedDate = {
  year: number;
  /** 1 to 12. */
  month: number;
  day: number;
  /** Null when the text has no time. */
  hour: number | null;
  minute: number;
  second: number;
  millisecond: number;
  /** Minutes east of UTC when the text names a time zone; null when it doesn't (the time is then the workspace's). */
  offsetMinutes: number | null;
};

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const monthOf = (name: string): number => {
  const word = name.toLowerCase();
  const at = MONTHS.findIndex((month) => month === word || month.slice(0, 3) === word || (month === "september" && word === "sept"));
  return at + 1;
};

/** A year after a month's name: 27 is 2027, 98 is 1998, the same border JavaScript and Windows use. */
const fullYear = (digits: string) => (digits.length === 2 ? Number(digits) + (Number(digits) < 50 ? 2000 : 1900) : Number(digits));

const YEAR_FIRST = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?!\d)/;
const NUMBERS = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4}|\d{2})(?!\d)/;
const WEEKDAY = /^(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,?\s+/i;
const DAY_MONTH_YEAR = /^(\d{1,2})(?:st|nd|rd|th)?[\s-]+([a-z]{3,9})\.?,?[\s-]+(\d{4}|\d{2})(?!\d)/i;
const MONTH_DAY_YEAR = /^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4}|\d{2})(?!\d)/i;
// What may follow the day: a time, then a zone, then the zone's name in brackets as JavaScript prints it.
const TIME = /^(?:T|,?\s+)(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?(?:\s*([ap])\.?m\.?)?(?:\s*(Z|UTC|GMT)?(?:([+-])(\d{2})(?::?(\d{2}))?)?)?(?:\s+\([^)]*\))?$/i;

/** Which of the first two numbers is the day: the order in which the workspace's format shows them. */
function numbersOrder(dateFormat: string): { dayFirst: boolean; shortYear: boolean } | null {
  const day = dateFormat.search(/d/), month = dateFormat.search(/M/), year = dateFormat.search(/y/);
  // A format with the year first is read by the year-first rule above.
  if (day < 0 || month < 0 || year < Math.max(day, month)) return null;
  return { dayFirst: day < month, shortYear: !/yyyy/.test(dateFormat) };
}

/** The date a text means, or null when it is none of the forms above. `dateFormat`: the workspace's own. */
export function readTypedDate(value: unknown, dateFormat: string = WORKSPACE_DATE_FORMAT): TypedDate | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).trim();
  if (!text || text.length > 80) return null;

  let year = 0, month = 0, day = 0, rest: string | null = null;
  const yearFirst = YEAR_FIRST.exec(text);
  if (yearFirst) {
    [year, month, day] = [Number(yearFirst[1]), Number(yearFirst[3]), Number(yearFirst[4])];
    rest = text.slice(yearFirst[0].length);
  } else {
    const numbers = NUMBERS.exec(text), order = numbers ? numbersOrder(dateFormat) : null;
    if (numbers) {
      // 05/01/27: only when the workspace itself writes a year with two digits.
      if (!order || (numbers[4].length === 2 && !order.shortYear)) return null;
      [day, month] = order.dayFirst ? [Number(numbers[1]), Number(numbers[3])] : [Number(numbers[3]), Number(numbers[1])];
      year = numbers[4].length === 2 ? 2000 + Number(numbers[4]) : Number(numbers[4]);
      rest = text.slice(numbers[0].length);
    } else {
      const named = text.replace(WEEKDAY, "");
      const dayMonth = DAY_MONTH_YEAR.exec(named), monthDay = dayMonth ? null : MONTH_DAY_YEAR.exec(named);
      if (dayMonth) [day, month, year] = [Number(dayMonth[1]), monthOf(dayMonth[2]), fullYear(dayMonth[3])];
      else if (monthDay) [month, day, year] = [monthOf(monthDay[1]), Number(monthDay[2]), fullYear(monthDay[3])];
      else return null;
      rest = named.slice((dayMonth ?? monthDay)![0].length);
    }
  }

  // 31/02 would quietly become 3 March; a year before 1000 is a slip of the hand.
  const real = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 || month < 1 || month > 12 || day < 1 || real.getUTCMonth() !== month - 1 || real.getUTCDate() !== day) return null;

  const date: TypedDate = { year, month, day, hour: null, minute: 0, second: 0, millisecond: 0, offsetMinutes: null };
  if (!rest) return date;
  const time = TIME.exec(rest);
  if (!time) return null;
  let hour = Number(time[1]);
  const minute = Number(time[2]), second = Number(time[3] ?? 0), half = time[5]?.toLowerCase();
  if (half) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (half === "p" ? 12 : 0);
  }
  if (hour > 23 || minute > 59 || second > 59) return null;
  const named = !!time[6], sign = time[7];
  const offsetMinutes = sign ? (sign === "-" ? -1 : 1) * (Number(time[8]) * 60 + Number(time[9] ?? 0)) : named ? 0 : null;
  if (sign && (Number(time[8]) > 14 || Number(time[9] ?? 0) > 59)) return null;
  return { ...date, hour, minute, second, millisecond: Number((time[4] ?? "").padEnd(3, "0").slice(0, 3)), offsetMinutes };
}

const two = (value: number) => String(value).padStart(2, "0");

/** The day as the CRM stores and sorts it: 2027-01-05. */
export const typedDay = (date: Pick<TypedDate, "year" | "month" | "day">) => `${date.year}-${two(date.month)}-${two(date.day)}`;

/** A day written in a date format (dd/MM/yyyy -> 05/01/2027). */
function inFormat(dateFormat: string, date: Pick<TypedDate, "year" | "month" | "day">): string {
  const parts: Record<string, string> = { yyyy: String(date.year), yy: two(date.year % 100), dd: two(date.day), d: String(date.day), MM: two(date.month), M: String(date.month) };
  return dateFormat.replace(/yyyy|yy|dd|d|MM|M/g, (token) => parts[token]);
}

/** What a person is told when a date can't be read: what to write, with the workspace's own format as the example. */
export function typedDateHint(dateFormat: string = WORKSPACE_DATE_FORMAT): string {
  const example = { year: 2027, month: 1, day: 5 };
  const own = numbersOrder(dateFormat) ? inFormat(dateFormat, example) : null;
  return `Write dates as ${typedDay(example)}${own && own !== typedDay(example) ? ` or ${own}` : ""}.`;
}

/** A read date in words nobody can take for another day: "5 Jan 2004", with its time when it has one ("5 Jan 2004, 10:00"). */
export function describeTypedDate(date: TypedDate): string {
  const day = `${date.day} ${MONTHS[date.month - 1][0].toUpperCase()}${MONTHS[date.month - 1].slice(1, 3)} ${date.year}`;
  if (date.hour === null) return day;
  const offset = date.offsetMinutes;
  const zone = offset === null ? "" : offset === 0 ? " UTC" : ` UTC${offset < 0 ? "-" : "+"}${two(Math.floor(Math.abs(offset) / 60))}:${two(Math.abs(offset) % 60)}`;
  return `${day}, ${two(date.hour)}:${two(date.minute)}${date.second ? `:${two(date.second)}` : ""}${zone}`;
}
