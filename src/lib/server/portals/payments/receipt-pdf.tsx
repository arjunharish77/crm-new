import React from "react";
import type { Styles } from "@react-pdf/renderer";
import { GATEWAY_LABELS, METHOD_LABELS, minorToDecimal } from "@/lib/portals/payments";
import type { ReceiptRow, ReceiptSnapshot } from "./receipts";

// Draws a receipt, tax invoice or credit note from the copy that was frozen when it was issued. Loaded with a real
// import() for the same reason as invoice-pdf.tsx (the worker runs as CommonJS).
let library: typeof import("@react-pdf/renderer") | null = null;
const pdf = () => { if (!library) throw new Error("@react-pdf/renderer is not loaded"); return library; };

const sheet = <K extends string>(styles: Record<K, Styles[string]>) => styles;
const styles = sheet({
  page: { padding: 40, fontSize: 10, fontFamily: "Helvetica", color: "#1f2937" }, between: { flexDirection: "row", justifyContent: "space-between" }, title: { fontSize: 18, fontFamily: "Helvetica-Bold", marginBottom: 4 },
  test: { backgroundColor: "#fef3c7", padding: 6, marginBottom: 14, textAlign: "center", fontFamily: "Helvetica-Bold" }, label: { color: "#6b7280", fontSize: 8, marginBottom: 3 }, strong: { fontFamily: "Helvetica-Bold" }, half: { width: "48%" }, gap: { marginTop: 20 }, line: { marginBottom: 2 },
  head: { flexDirection: "row", paddingVertical: 6, paddingHorizontal: 6, backgroundColor: "#f3f4f6", fontFamily: "Helvetica-Bold" }, row: { flexDirection: "row", paddingVertical: 6, paddingHorizontal: 6, borderBottom: "1pt solid #e5e7eb" }, wide: { flex: 1 }, sac: { width: 70, textAlign: "center" }, amount: { width: 110, textAlign: "right" },
  sums: { marginTop: 10, alignItems: "flex-end" }, sum: { flexDirection: "row", justifyContent: "space-between", width: 260, paddingVertical: 3, paddingHorizontal: 6 }, total: { flexDirection: "row", justifyContent: "space-between", width: 260, paddingVertical: 6, paddingHorizontal: 6, borderTop: "1pt solid #9ca3af", fontFamily: "Helvetica-Bold", fontSize: 12 }, foot: { marginTop: 28, fontSize: 9, color: "#6b7280" },
});
// The built-in font has no rupee sign and no letters beyond Western ones, so the currency is written out.
const money = (minor: number, currency: string) => {
  const [whole, cents] = minorToDecimal(minor).split("."), last = whole.slice(-3), rest = whole.slice(0, -3);
  const grouped = currency === "INR" ? (rest ? `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ",")},${last}` : last) : whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${currency} ${grouped}.${cents}`;
};
const longDay = (day: string) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${day}T00:00:00Z`));
const percent = (bp: number) => `${Number((bp / 100).toFixed(2))}%`;

function Party({ title, party, isInvoice }: { title: string; party: ReceiptSnapshot["seller"]; isInvoice: boolean }) {
  const { View, Text } = pdf();
  return (
    <View style={styles.half}>
      <Text style={styles.label}>{title}</Text>
      <Text style={[styles.strong, styles.line]}>{party.name}</Text>
      {party.address ? <Text style={styles.line}>{party.address}</Text> : null}
      {party.state ? <Text style={styles.line}>{party.state}{isInvoice && party.stateCode ? ` (${party.stateCode})` : ""}</Text> : null}
      {party.gstin ? <Text style={styles.line}>GSTIN {party.gstin}</Text> : null}
    </View>
  );
}
function ReceiptDocument({ kind, doc }: { kind: ReceiptRow["kind"]; doc: ReceiptSnapshot }) {
  const { Document, Page, View, Text } = pdf(), { amounts, currency, gst } = doc, back = kind === "CREDIT_NOTE" || kind === "REFUND_NOTE";
  const half = gst ? percent(gst.rateBp / 2) : "";
  const sums: Array<[string, number]> = gst
    ? [["Taxable amount", amounts.taxableMinor], ...(amounts.igstMinor ? [[`IGST ${percent(gst.rateBp)}`, amounts.igstMinor] as [string, number]] : [[`CGST ${half}`, amounts.cgstMinor] as [string, number], [`SGST ${half}`, amounts.sgstMinor] as [string, number]])] : [];
  const paid = [doc.payment.method ? METHOD_LABELS[doc.payment.method] ?? doc.payment.method : null, doc.payment.provider === "OFFLINE" ? null : GATEWAY_LABELS[doc.payment.provider as keyof typeof GATEWAY_LABELS]].filter(Boolean).join(", ");
  const facts: Array<[string, string]> = [
    ["Date", longDay(doc.day)], ...(doc.against ? [[kind === "CREDIT_NOTE" ? "Against tax invoice" : "Against receipt", doc.against] as [string, string]] : []), ["For", `${doc.portal}, no. ${doc.submission}`], ...(gst?.placeOfSupply ? [["Place of supply", gst.placeOfSupply] as [string, string]] : []),
    ...(paid ? [["Paid by", paid] as [string, string]] : []), ["Payment reference", doc.payment.gatewayPaymentId ?? doc.payment.offlineReference ?? doc.payment.reference], ...(doc.reason ? [["Reason", doc.reason] as [string, string]] : []),
  ];
  return (
    <Document title={`${doc.title} ${doc.number}`}>
      <Page size="A4" style={styles.page}>
        {doc.isTest ? <Text style={styles.test}>TEST. No money was paid. This is not a valid document.</Text> : null}
        <View style={styles.between}><View><Text style={styles.title}>{doc.title}</Text><Text>No. {doc.number}</Text></View></View>
        <View style={[styles.between, styles.gap]}><Party title="From" party={doc.seller} isInvoice={!!gst} /><Party title={back ? "To" : "Received from"} party={doc.buyer} isInvoice={!!gst} /></View>
        <View style={styles.gap}>{facts.map(([label, value]) => <View key={label} style={{ flexDirection: "row", marginBottom: 3 }}><Text style={{ width: 120, color: "#6b7280" }}>{label}</Text><Text style={styles.wide}>{value}</Text></View>)}</View>
        <View style={styles.gap}>
          <View style={styles.head}><Text style={styles.wide}>{back ? "Given back for" : "Description"}</Text>{gst ? <Text style={styles.sac}>SAC</Text> : null}<Text style={styles.amount}>Amount</Text></View>
          <View style={styles.row}><Text style={styles.wide}>{doc.line.name}</Text>{gst ? <Text style={styles.sac}>{doc.line.sac ?? ""}</Text> : null}<Text style={styles.amount}>{money(gst ? amounts.taxableMinor : amounts.totalMinor, currency)}</Text></View>
        </View>
        <View style={styles.sums}>
          {sums.map(([label, value]) => <View key={label} style={styles.sum}><Text>{label}</Text><Text>{money(value, currency)}</Text></View>)}
          <View style={styles.total}><Text>{back ? "Given back" : gst ? "Total" : "Received"}</Text><Text>{money(amounts.totalMinor, currency)}</Text></View>
          {!back && amounts.discountMinor > 0 ? <View style={styles.sum}><Text>Discount already taken off</Text><Text>{money(amounts.discountMinor, currency)}</Text></View> : null}
          {!back && amounts.leftMinor > 0 ? <View style={styles.sum}><Text>Still to pay of this fee</Text><Text>{money(amounts.leftMinor, currency)}</Text></View> : null}
        </View>
        <View style={styles.foot}>{doc.note ? <Text style={{ marginBottom: 6 }}>{doc.note}</Text> : null}<Text>Made by a computer; it is valid without a signature.</Text></View>
      </Page>
    </Document>
  );
}
export async function receiptPdf(receipt: Pick<ReceiptRow, "kind" | "snapshot">): Promise<Buffer> {
  library ??= await import("@react-pdf/renderer");
  return library.renderToBuffer(<ReceiptDocument kind={receipt.kind} doc={receipt.snapshot} />);
}
export async function receiptResponse(receipt: Pick<ReceiptRow, "kind" | "snapshot" | "number">): Promise<Response> {
  const bytes = await receiptPdf(receipt);
  return new Response(new Uint8Array(bytes), { headers: { "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${receipt.number.replace(/[^A-Za-z0-9-]/g, "-")}.pdf"`, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
}
