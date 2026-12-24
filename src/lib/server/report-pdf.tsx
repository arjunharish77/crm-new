import { redactForLog } from "@/lib/log-redaction";
import React from "react";
import type { Styles } from "@react-pdf/renderer";
import { DEFAULT_SERVER_TIME_ZONE, formatTenantDateTime } from "@/lib/server/date-format";
import { printedWidget } from "@/lib/server/widget-print";

// Load @react-pdf/renderer through a native dynamic import(), never a static import. Under `tsx scripts/worker.ts`
// (CommonJS mode) a static import is compiled to require(), and Node then resolves @react-pdf/textkit's nested
// import of "@react-pdf/hyphenate/en-us" with the require condition, which that package does not export
// (ERR_PACKAGE_PATH_NOT_EXPORTED). A dynamic import() stays native ESM, so the whole graph resolves correctly.
// Next's bundler handles the same import() as before.
let pdfLib: typeof import("@react-pdf/renderer") | null = null;
async function loadPdfLib() {
  pdfLib ??= await import("@react-pdf/renderer");
  return pdfLib;
}
function pdf() {
  if (!pdfLib) throw new Error("@react-pdf/renderer is not loaded");
  return pdfLib;
}

// Gap checklist Module 17, item 4/19: dashboard/report PDF rendering. Reuses the exact
// @react-pdf/renderer + raw-PDF-fallback pattern already established in invoice-pdf.tsx --
// that library is a real, pre-existing dependency (partner invoices already render real PDFs
// with it), so this is wiring an existing capability to a new surface, not adding PDF support
// from scratch (a prior checklist note claiming "no PDF library exists anywhere in this
// codebase" was factually wrong, confirmed by direct check before writing this).

const MAX_ROWS = 200;
const MAX_COLUMNS = 8;

// Same role as StyleSheet.create, without needing the library loaded at module scope.
const sheet = <K extends string>(styles: Record<K, Styles[string]>) => styles;
const styles = sheet({
  page: { padding: 32, fontSize: 9, fontFamily: "Helvetica" },
  title: { fontSize: 16, fontWeight: 700, marginBottom: 4 },
  subtitle: { fontSize: 9, color: "#666", marginBottom: 16 },
  table: { borderTop: "1pt solid #ddd", borderBottom: "1pt solid #ddd" },
  headerRow: { flexDirection: "row", backgroundColor: "#f5f5f5", paddingVertical: 5, fontWeight: 700 },
  row: { flexDirection: "row", paddingVertical: 4, borderBottom: "1pt solid #eee" },
  cell: { flex: 1, paddingHorizontal: 3 },
  section: { marginBottom: 14 },
  sectionTitle: { fontSize: 11, fontWeight: 700, marginBottom: 4 },
  note: { marginTop: 10, fontSize: 8, color: "#999" },
});

// The built-in PDF font has no rupee sign (it printed as another character).
const printable = (text: string) => text.replace(/\u20b9\s?/g, "INR ").replace(/\u00a0/g, " ");

function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return printable(String(value));
}

// The workspace's own date and time, not the server's.
const generatedLine = (generatedAt: string, timeZone?: string) => `Generated ${formatTenantDateTime(generatedAt, timeZone)}`;

type PdfSheet = { title: string; rows: Record<string, unknown>[] };
type ReportPdf = { title: string; generatedAt: string; timeZone?: string; sheets: PdfSheet[] };

// A report's main table can be wider than a dashboard widget's.
const MAX_REPORT_COLUMNS = 12;

function ReportDocument({ title, generatedAt, timeZone, sheets }: ReportPdf) {
  const { Document, Page, View, Text } = pdf();
  const filled = sheets.filter((sheet) => sheet.rows.length);
  const cut = filled.some((sheet) => sheet.rows.length > MAX_ROWS || Object.keys(sheet.rows[0]).length > MAX_REPORT_COLUMNS);

  return (
    <Document>
      <Page size="A4" orientation="landscape" style={styles.page}>
        <Text style={styles.title}>{title}</Text>
        <Text style={styles.subtitle}>{generatedLine(generatedAt, timeZone)}</Text>
        {filled.length ? filled.map((sheet, sheetIndex) => {
          const columns = Object.keys(sheet.rows[0]).slice(0, MAX_REPORT_COLUMNS);
          return (
            <View key={sheetIndex} style={styles.section}>
              {filled.length > 1 ? <Text style={styles.sectionTitle}>{printable(sheet.title)}</Text> : null}
              <View style={styles.table}>
                <View style={styles.headerRow}>
                  {columns.map((column) => <Text key={column} style={styles.cell}>{printable(column)}</Text>)}
                </View>
                {sheet.rows.slice(0, MAX_ROWS).map((row, index) => (
                  <View style={styles.row} key={index} wrap={false}>
                    {columns.map((column) => <Text key={column} style={styles.cell}>{cellText(row[column])}</Text>)}
                  </View>
                ))}
              </View>
            </View>
          );
        }) : <Text>Nothing to show for the chosen dates and filters.</Text>}
        {cut ? (
          <Text style={styles.note}>
            Each table shows up to {MAX_ROWS} rows and {MAX_REPORT_COLUMNS} columns. Export as CSV or Excel for everything.
          </Text>
        ) : null}
      </Page>
    </Document>
  );
}

function escapePdfText(value: unknown) {
  return String(value ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

function renderFallbackPdf({ title, generatedAt, timeZone, sheets }: ReportPdf) {
  const lines = [
    title,
    generatedLine(generatedAt, timeZone),
    "",
    ...sheets.filter((sheet) => sheet.rows.length).flatMap((sheet) => {
      const columns = Object.keys(sheet.rows[0]).slice(0, MAX_REPORT_COLUMNS);
      return [sheet.title, columns.map(printable).join(" | "), ...sheet.rows.slice(0, MAX_ROWS).map((row) => columns.map((column) => cellText(row[column])).join(" | ")), ""];
    }),
  ];
  const textOperations = lines
    .slice(0, 55)
    .map((line, index) => `BT /F1 9 Tf 30 ${560 - index * 12} Td (${escapePdfText(line)}) Tj ET`)
    .join("\n");
  const stream = `${textOperations}\n`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    `5 0 obj\n<< /Length ${Buffer.byteLength(stream, "utf8")} >>\nstream\n${stream}endstream\nendobj\n`,
  ];
  let offset = "%PDF-1.4\n".length;
  const xref = objects.map((object) => {
    const current = offset;
    offset += Buffer.byteLength(object, "utf8");
    return current;
  });
  const body = objects.join("");
  const xrefStart = Buffer.byteLength("%PDF-1.4\n", "utf8") + Buffer.byteLength(body, "utf8");
  const trailer = [
    "xref",
    `0 ${objects.length + 1}`,
    "0000000000 65535 f ",
    ...xref.map((item) => `${String(item).padStart(10, "0")} 00000 n `),
    "trailer",
    `<< /Size ${objects.length + 1} /Root 1 0 R >>`,
    "startxref",
    String(xrefStart),
    "%%EOF",
    "",
  ].join("\n");
  return Buffer.from(`%PDF-1.4\n${body}${trailer}`, "utf8");
}

export async function renderReportPdf(props: ReportPdf): Promise<Buffer> {
  try {
    const { renderToBuffer } = await loadPdfLib();
    return await renderToBuffer(<ReportDocument {...props} />);
  } catch (error) {
    console.error("REPORT_TABLE_REACT_PDF_FAILED", redactForLog(error));
    return renderFallbackPdf(props);
  }
}

export async function renderReportTablePdf({ rows, ...props }: { title: string; generatedAt: string; timeZone?: string; rows: Record<string, unknown>[] }): Promise<Buffer> {
  return renderReportPdf({ ...props, sheets: [{ title: props.title, rows }] });
}

// Gap checklist Module 17's advanced dashboard builder, "export/schedule for a whole dashboard"
// sub-item -- per explicit user direction, one combined PDF (not a scheduled digest email).
// "Dashboard" here is a DashboardTab (see the versioning bullet's own note on this) -- one page
// per widget currently on that tab, in the same combined document, reusing this file's existing
// table styles rather than inventing a second visual language.
export type DashboardPdfWidget = { title: string; type: string; data: unknown; config?: unknown; unavailable?: boolean | string };
type DashboardTabPdf = { tabName: string; generatedAt: string; timeZone?: string; widgets: DashboardPdfWidget[]; /** The dashboard's filters in words. */ filters?: string | null; leadStatus?: (value: string) => string };

const NOT_AVAILABLE = "This isn't available to you.";

// The words and numbers of the widget on screen; one line for a widget this person can't see.
function printed(widget: DashboardPdfWidget, timeZone?: string, leadStatus?: DashboardTabPdf["leadStatus"]) {
  if (widget.unavailable) return { text: typeof widget.unavailable === "string" ? widget.unavailable : NOT_AVAILABLE };
  return printedWidget(widget, timeZone ?? DEFAULT_SERVER_TIME_ZONE, leadStatus);
}

function DashboardTabDocument({ tabName, generatedAt, timeZone, widgets, filters, leadStatus }: DashboardTabPdf) {
  const { Document, Page, View, Text } = pdf();
  return (
    <Document>
      {widgets.length === 0 ? (
        <Page size="A4" orientation="landscape" style={styles.page}>
          <Text style={styles.title}>{tabName}</Text>
          <Text style={styles.subtitle}>{generatedLine(generatedAt, timeZone)}</Text>
          <Text>This dashboard has no widgets yet.</Text>
        </Page>
      ) : (
        widgets.map((widget, index) => {
          const content = printed(widget, timeZone, leadStatus);
          return (
            <Page key={index} size="A4" orientation="landscape" style={styles.page}>
              <Text style={styles.title}>{tabName}</Text>
              <Text style={styles.subtitle}>
                {widget.title} &middot; {generatedLine(generatedAt, timeZone)}{filters ? ` · ${printable(filters)}` : ""}
              </Text>
              {"text" in content ? (
                <Text>{printable(content.text)}</Text>
              ) : (
                <View style={styles.table}>
                  <View style={styles.headerRow}>
                    {content.columns.slice(0, MAX_COLUMNS).map((column, columnIndex) => (
                      <Text key={columnIndex} style={styles.cell}>
                        {printable(column)}
                      </Text>
                    ))}
                  </View>
                  {content.rows.slice(0, MAX_ROWS).map((row, rowIndex) => (
                    <View style={styles.row} key={rowIndex}>
                      {row.slice(0, MAX_COLUMNS).map((cell, cellIndex) => (
                        <Text key={cellIndex} style={styles.cell}>
                          {printable(cell)}
                        </Text>
                      ))}
                    </View>
                  ))}
                </View>
              )}
              {"rows" in content && (content.rows.length > MAX_ROWS || content.columns.length > MAX_COLUMNS) ? (
                <Text style={styles.note}>Showing {Math.min(content.rows.length, MAX_ROWS)} of {content.rows.length} rows and up to {MAX_COLUMNS} columns.</Text>
              ) : null}
            </Page>
          );
        })
      )}
    </Document>
  );
}

function renderFallbackDashboardPdf({ tabName, generatedAt, timeZone, widgets, filters, leadStatus }: DashboardTabPdf) {
  const lines = [
    tabName,
    generatedLine(generatedAt, timeZone),
    ...(filters ? [printable(filters)] : []),
    "",
    ...widgets.flatMap((widget) => {
      const content = printed(widget, timeZone, leadStatus);
      if ("text" in content) return [widget.title, `  ${printable(content.text)}`, ""];
      return [widget.title, ...[content.columns, ...content.rows.slice(0, MAX_ROWS)].map((row) => `  ${row.slice(0, MAX_COLUMNS).map(printable).join(" | ")}`), ""];
    }),
  ];
  const textOperations = lines
    .slice(0, 55)
    .map((line, index) => `BT /F1 9 Tf 30 ${560 - index * 12} Td (${escapePdfText(line)}) Tj ET`)
    .join("\n");
  const stream = `${textOperations}\n`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    `5 0 obj\n<< /Length ${Buffer.byteLength(stream, "utf8")} >>\nstream\n${stream}endstream\nendobj\n`,
  ];
  let offset = "%PDF-1.4\n".length;
  const xref = objects.map((object) => {
    const current = offset;
    offset += Buffer.byteLength(object, "utf8");
    return current;
  });
  const body = objects.join("");
  const xrefStart = Buffer.byteLength("%PDF-1.4\n", "utf8") + Buffer.byteLength(body, "utf8");
  const trailer = [
    "xref",
    `0 ${objects.length + 1}`,
    "0000000000 65535 f ",
    ...xref.map((item) => `${String(item).padStart(10, "0")} 00000 n `),
    "trailer",
    `<< /Size ${objects.length + 1} /Root 1 0 R >>`,
    "startxref",
    String(xrefStart),
    "%%EOF",
    "",
  ].join("\n");
  return Buffer.from(`%PDF-1.4\n${body}${trailer}`, "utf8");
}

export async function renderDashboardTabPdf(props: DashboardTabPdf): Promise<Buffer> {
  try {
    const { renderToBuffer } = await loadPdfLib();
    return await renderToBuffer(<DashboardTabDocument {...props} />);
  } catch (error) {
    console.error("DASHBOARD_TAB_REACT_PDF_FAILED", redactForLog(error));
    return renderFallbackDashboardPdf(props);
  }
}
