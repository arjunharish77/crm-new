// P3 WP-3M: every row's outcome and reason as a CSV (cells are formula-safe on the server). Fetched rather
// than linked, so a failure shows as a message. Shared by Settings › Integrations › Imports and the
// import wizard (piece 4).
export async function downloadImportReport(jobId: string) {
    const response = await fetch(`/api/integrations/csv/jobs/${encodeURIComponent(jobId)}/report`);
    if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body?.message || "The report couldn't be downloaded.");
    }
    const disposition = response.headers.get("Content-Disposition") ?? "";
    const name = /filename="([^"]+)"/.exec(disposition)?.[1] ?? `import-report-${jobId.slice(0, 8)}.csv`;
    const url = URL.createObjectURL(await response.blob());
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/** Saves text as a downloaded file (the sample CSV). */
export function downloadTextFile(name: string, text: string, type = "text/csv") {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
}
