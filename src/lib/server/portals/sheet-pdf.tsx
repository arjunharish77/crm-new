import React from "react";
import type { Styles } from "@react-pdf/renderer";
import { pdfFamilies, pdfText } from "@/lib/server/pdf-fonts";

// One application or request as a PDF: what was answered, the documents and the fees. Who may see what is decided
// before (sheet.ts); this only draws. Loaded with a real import(), see payments/receipt-pdf.tsx.

export type SheetRow = { label: string; text: string | null };
export type Sheet = {
  /** The site or portal it belongs to. */
  heading: string; title: string; number: number; isTest: boolean; facts: SheetRow[];
  sections: Array<{ title: string; rows: SheetRow[] }>; documents: SheetRow[]; fees: SheetRow[]; madeAt: string;
};
let library: typeof import("@react-pdf/renderer") | null = null;

const sheet = <K extends string>(styles: Record<K, Styles[string]>) => styles;
const styles = sheet({
  page: { paddingTop: 36, paddingBottom: 48, paddingHorizontal: 40, fontSize: 9.5, lineHeight: 1.45, color: "#1f2937" }, muted: { color: "#6b7280" }, bold: { fontWeight: 700 }, title: { fontSize: 16, fontWeight: 700, lineHeight: 1.3, marginTop: 2, marginBottom: 8 },
  test: { backgroundColor: "#fef3c7", padding: 5, marginBottom: 10, textAlign: "center", fontWeight: 700 }, facts: { flexDirection: "row", flexWrap: "wrap", borderTop: "1pt solid #e5e7eb", borderBottom: "1pt solid #e5e7eb", paddingVertical: 6 }, fact: { width: "50%", paddingVertical: 2, paddingRight: 10 },
  section: { fontSize: 11.5, fontWeight: 700, marginTop: 14, marginBottom: 4 }, row: { flexDirection: "row", paddingVertical: 3.5, borderBottom: "0.5pt solid #e5e7eb" }, label: { width: "38%", paddingRight: 12, color: "#6b7280" }, value: { width: "62%" },
  foot: { position: "absolute", top: 806, left: 40, right: 40, fontSize: 8, color: "#6b7280" },
});

function SheetDocument({ doc, families }: { doc: Sheet; families: string[] }) {
  const { Document, Page, View, Text } = library!, name = `${doc.title}, no. ${doc.number}`;
  const rows = (list: SheetRow[]) => list.map((row, at) => <View key={at} style={styles.row}><Text style={styles.label}>{row.label}</Text><Text style={styles.value}>{row.text ?? "–"}</Text></View>);
  // A heading never stays behind alone at the foot of a page.
  const part = (title: string, list: SheetRow[], at: string) => list.length ? <View key={at}><Text style={styles.section} minPresenceAhead={40}>{title}</Text>{rows(list)}</View> : null;
  return (
    <Document title={name} creator="" producer="">
      <Page size="A4" style={[styles.page, { fontFamily: families }] as never}>
        <Text style={styles.foot} fixed render={({ pageNumber, totalPages }) => `${name}. Made on ${doc.madeAt}. Page ${pageNumber} of ${totalPages}`} />
        {doc.isTest ? <Text style={styles.test}>Test</Text> : null}
        <Text style={styles.muted}>{doc.heading}</Text>
        <Text style={styles.title}>{name}</Text>
        <View style={styles.facts}>{doc.facts.map((fact, at) => <View key={at} style={styles.fact}><Text><Text style={styles.muted}>{fact.label}: </Text>{fact.text ?? "–"}</Text></View>)}</View>
        {doc.sections.map((section, at) => part(section.title, section.rows, `section-${at}`))}
        {part("Documents", doc.documents, "documents")}
        {part("Fees", doc.fees, "fees")}
      </Page>
    </Document>
  );
}
/**
 * Drawing holds up the whole server while it runs, and Indian letters take several times as long as Western ones. So a
 * file has room for about 40,000 Western letters of answers or 10,000 Indian ones; longer texts are cut, and say so.
 */
const ROOM = 40_000, CUT = " … (shortened, the whole text is on the page)";
export function fitting(doc: Sheet, room = ROOM): Sheet {
  const cost = (letter: string) => (letter >= "\u0900" && letter <= "\u0D7F" ? 4 : 1);
  const fit = (row: SheetRow): SheetRow => {
    if (!row.text) return row;
    let at = 0;
    for (; at < row.text.length && room > 0; at += 1) room -= cost(row.text[at]);
    return at < row.text.length ? { ...row, text: `${row.text.slice(0, at)}${CUT}` } : row;
  };
  return { ...doc, facts: doc.facts.map(fit), sections: doc.sections.map((section) => ({ ...section, rows: section.rows.map(fit) })), documents: doc.documents.map(fit) };
}
let last: Promise<unknown> = Promise.resolve();
/** One at a time: others wait their turn, and between two the server gets to everybody else. */
export function sheetPdf(raw: Sheet): Promise<Buffer> {
  const mine = last.catch(() => undefined).then(() => new Promise((next) => setImmediate(next))).then(() => draw(fitting(raw)));
  last = mine;
  return mine;
}
async function draw(raw: Sheet): Promise<Buffer> {
  library ??= await import("@react-pdf/renderer");
  const doc = JSON.parse(JSON.stringify(raw), (_key, value) => (typeof value === "string" ? pdfText(value) : value)) as Sheet;
  return library.renderToBuffer(<SheetDocument doc={doc} families={await pdfFamilies(library, JSON.stringify(doc))} />);
}
export async function sheetResponse(doc: Sheet): Promise<Response> {
  const bytes = await sheetPdf(doc), name = `${doc.title.normalize("NFKD").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "application"}-${doc.number}`;
  return new Response(new Uint8Array(bytes), { headers: { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${name}.pdf"`, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
}
