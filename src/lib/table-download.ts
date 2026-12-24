import { csvQuotedCell } from "@/lib/csv-safe";

// A small table (settings, summaries, a report's own table) as a file, made in the browser from what is
// already on the screen: no request, and nothing in it that the page doesn't show. Lists of records use the
// server's export instead, which applies the template's Export action and the approval rules.

const SKIPPED = ".sr-only, svg, script, style, [data-no-export]";

/** What a cell says, with a comma between its lines; a switch or tick box reads as Yes or No. */
export function cellText(cell: Element): string {
    const given = cell.getAttribute("data-export");
    if (given !== null) return given;
    const parts: string[] = [""];
    const next = () => { if (parts[parts.length - 1]) parts.push(""); };
    const walk = (node: Node) => {
        if (node.nodeType === Node.TEXT_NODE) {
            parts[parts.length - 1] += node.textContent ?? "";
            return;
        }
        if (!(node instanceof Element) || node.matches(SKIPPED)) return;
        const role = node.getAttribute("role");
        if (role === "switch" || role === "checkbox") {
            parts[parts.length - 1] += node.getAttribute("aria-checked") === "true" ? "Yes" : "No";
            return;
        }
        if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) {
            if (node instanceof HTMLInputElement && (node.type === "checkbox" || node.type === "radio")) parts[parts.length - 1] += node.checked ? "Yes" : "No";
            else if (!(node instanceof HTMLInputElement && node.type === "password")) parts[parts.length - 1] += node.value;
            return;
        }
        const style = getComputedStyle(node);
        const ownLine = node !== cell && !style.display.startsWith("inline");
        if (ownLine) next();
        else if (node !== cell && parseFloat(style.marginLeft) > 0) parts[parts.length - 1] += " "; // a gap on screen is a space in the file
        node.childNodes.forEach(walk);
        if (ownLine) next();
    };
    walk(cell);
    return parts.map((part) => part.replace(/\s+/g, " ").trim()).filter(Boolean).join(", ");
}

/** The rows of a table on the screen, without its button columns and its "loading" or detail rows. */
export function tableRows(table: HTMLTableElement): string[][] {
    const headRow = table.tHead?.rows[table.tHead.rows.length - 1];
    // The column of tick boxes for choosing rows isn't data.
    const heads = headRow ? [...headRow.cells].map((cell) => (cell.querySelector('[role="checkbox"], input[type="checkbox"]') ? "" : cellText(cell))) : [];
    const kept = heads.flatMap((head, index) => (head && !/^actions?$/i.test(head) ? [index] : []));
    const body = [...table.tBodies, ...(table.tFoot ? [table.tFoot] : [])].flatMap((part) => [...part.rows]).filter((row) => row.cells.length === heads.length && !row.hasAttribute("data-pager"));
    return [kept.map((index) => heads[index]), ...body.map((row) => kept.map((index) => cellText(row.cells[index])))];
}

/** Saves rows as a CSV that opens in a spreadsheet with its accents and rupee signs intact. */
export function downloadCsv(name: string, rows: unknown[][]) {
    const text = rows.map((row) => row.map(csvQuotedCell).join(",")).join("\r\n");
    const url = URL.createObjectURL(new Blob(["\uFEFF", text], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "") || "table"}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
