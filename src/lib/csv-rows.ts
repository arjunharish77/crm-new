// Reading CSV text in the browser: the imports of the CRM and an agency's file (docs/crm/LEAD_SOURCES_PLAN.md).

/** The filled rows as cells, and where each stands in the file, empty rows counted, as a spreadsheet numbers them. */
export function csvRows(text: string): { rows: string[][]; lines: number[] } {
    const rows: string[][] = [], lines: number[] = [];
    let line = 1;
    let current = "";
    let row: string[] = [];
    let quoted = false;

    for (let i = 0; i < text.length; i += 1) {
        const char = text[i];
        const next = text[i + 1];
        if (char === '"' && quoted && next === '"') {
            current += '"';
            i += 1;
        } else if (char === '"') {
            quoted = !quoted;
        } else if (char === "," && !quoted) {
            row.push(current.trim());
            current = "";
        } else if ((char === "\n" || char === "\r") && !quoted) {
            if (char === "\r" && next === "\n") i += 1;
            row.push(current.trim());
            if (row.some(Boolean)) { rows.push(row); lines.push(line); }
            line += 1;
            row = [];
            current = "";
        } else {
            current += char;
        }
    }

    row.push(current.trim());
    if (row.some(Boolean)) { rows.push(row); lines.push(line); }
    return { rows, lines };
}

export function parseCsv(text: string) {
    const { rows, lines } = csvRows(text), headers = rows[0] ?? [];
    return {
        headers,
        lines: lines.slice(1),
        rows: rows.slice(1).map((values) => Object.fromEntries(headers.map((header, index) => [header, values[index] ?? ""]))),
    };
}
