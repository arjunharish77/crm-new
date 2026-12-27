/**
 * The row numbers to name when a CSV import finds a problem: those of the file as a spreadsheet shows it, where empty
 * rows count too. `lines` comes from the browser; when it doesn't fit the rows, they are counted from below the heading.
 */
export function importLines(lines: unknown, count: number): number[] {
    const fits = Array.isArray(lines) && lines.length === count
        && lines.every((line, index) => Number.isSafeInteger(line) && line > (index ? lines[index - 1] : 1));
    return fits ? (lines as number[]) : Array.from({ length: count }, (_, index) => index + 2);
}
