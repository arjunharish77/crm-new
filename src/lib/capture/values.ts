// Values as somebody else's system wrote them.

/** Without the characters the database refuses in a text: NUL, and half of a pair, as cutting a text can leave behind. */
export const storable = (text: string): string => text.replaceAll("\0", "").replace(/\p{Cs}/gu, "");
/** The same for everything in a value that is kept as JSON. */
export const storableJson = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => (typeof item === "string" ? storable(item) : item));

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const isDay = (year: number, month: number, day: number) => year >= 1900 && year <= 9999 && month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
const written = (year: number, month: number, day: number) => `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

/**
 * A closing date the database takes, or null when it isn't a whole date ("March 2027", "Intake 2027", 30 February).
 * `dayFirst`: 05/03/2027 is the 5th of March, as written in India. Otherwise a date with slashes stays as it is, month first.
 */
export function closingDay(given: string, dayFirst: boolean): string | null {
  const text = given.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ].+)?$/.exec(text);
  if (iso) return isDay(+iso[1], +iso[2], +iso[3]) && !Number.isNaN(Date.parse(text)) ? text : null;
  const yearFirst = /^(\d{4})[/.](\d{1,2})[/.](\d{1,2})$/.exec(text);
  if (yearFirst) return isDay(+yearFirst[1], +yearFirst[2], +yearFirst[3]) ? written(+yearFirst[1], +yearFirst[2], +yearFirst[3]) : null;
  const time = /[ ,T]+\d{1,2}:\d{2}.*$/.exec(text), date = time ? text.slice(0, time.index) : text;
  const numbers = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(date);
  if (numbers) {
    const [day, month] = dayFirst ? [+numbers[1], +numbers[2]] : [+numbers[2], +numbers[1]];
    if (!isDay(+numbers[3], month, day)) return null;
    return dayFirst ? written(+numbers[3], month, day) : text;
  }
  // "5 March 2027", "5th Mar 2027", "Fri, Mar 5, 2027 10:00:00 GMT"
  const names = (date.match(/[a-z]+/gi) ?? []).map((word) => MONTHS.indexOf(word.toLowerCase().slice(0, 3))).filter((index) => index >= 0);
  const years = date.match(/(?<!\d)\d{4}(?!\d)/g) ?? [], days = date.match(/(?<!\d)\d{1,2}(?!\d)/g) ?? [];
  if (names.length !== 1 || years.length !== 1 || days.length !== 1 || !isDay(+years[0], names[0] + 1, +days[0])) return null;
  if (!time) return written(+years[0], names[0] + 1, +days[0]);
  const at = new Date(text);
  return Number.isNaN(at.getTime()) ? written(+years[0], names[0] + 1, +days[0]) : at.toISOString();
}
