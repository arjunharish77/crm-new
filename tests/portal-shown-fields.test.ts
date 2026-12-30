import { describe, expect, it } from "vitest";
import * as library from "@react-pdf/renderer";
import { defaultPortalSettings, portalSettingsSchema, readPortalSettings } from "@/lib/portals/settings";
import { factOf, shownFieldOf } from "@/lib/portals/shown-fields";
import { pdfFamilies, pdfText } from "@/lib/server/pdf-fonts";
import { sheetPdf } from "@/lib/server/portals/sheet-pdf";

const withFields = (shownFields: unknown) => portalSettingsSchema.safeParse({ ...defaultPortalSettings(), shownFields });

describe("fields of the CRM on a portal", () => {
  it("shows none unless chosen, also for settings from before", () => {
    expect(defaultPortalSettings().shownFields).toEqual([]);
    expect(readPortalSettings({ closedText: "Closed" }).shownFields).toEqual([]);
  });
  it("takes own fields only, each once, twenty at most", () => {
    expect(withFields([{ field: "lead.custom.city", label: "City" }]).success).toBe(true);
    for (const bad of [[{ field: "lead.email" }], [{ field: "user.custom.x" }], [{ field: "lead.custom.a" }, { field: "lead.custom.a" }], Array.from({ length: 21 }, (_, at) => ({ field: `lead.custom.f${at}` }))]) expect(withFields(bad).success).toBe(false);
  });
  it("knows which record a field belongs to", () => {
    expect(shownFieldOf("education", "application.custom.batch")).toEqual({ record: "application", key: "batch" });
    expect(shownFieldOf("education", "opportunity.custom.batch")).toBeNull();
    expect(shownFieldOf("request", "opportunity.custom.a.b")).toEqual({ record: "opportunity", key: "a.b" });
    expect(shownFieldOf("request", "lead.custom.city")).toEqual({ record: "lead", key: "city" });
  });
  it("writes values the page can show", () => {
    expect(factOf("A", "TEXT", " x ")).toEqual({ label: "A", kind: "TEXT", value: "x" });
    expect(factOf("A", "NUMBER", 0)?.value).toBe("0");
    expect(factOf("A", "BOOLEAN", false)).toEqual({ label: "A", kind: "YESNO", value: "no" });
    expect(factOf("A", "MULTI_SELECT", ["x", "y"])?.value).toBe("x, y");
    expect(factOf("A", "DATE", "2027-07-01")).toMatchObject({ kind: "DAY", value: "2027-07-01T00:00:00.000Z" });
    for (const empty of [null, undefined, "", [], "  ", {}]) expect(factOf("A", "TEXT", empty)).toBeNull();
    expect(factOf("A", "DATETIME", "soon")).toBeNull();
  });
});

describe("an application as a PDF", () => {
  it("loads only the letters a text needs", async () => {
    expect(await pdfFamilies(library, "Hello ₹500")).toEqual(["Noto Sans"]);
    expect(await pdfFamilies(library, "नमस्ते தமிழ்")).toEqual(["Noto Sans", "Noto Sans Devanagari", "Noto Sans Tamil"]);
  });
  it("writes a question mark for what no font has", () => {
    expect(pdfText("Good 👍 ₹5 नमस्ते")).toBe("Good ? ₹5 नमस्ते");
  });
  it("is made whatever people typed", async () => {
    const text = "తెలుగు స్త్రీ క్ష్మి ਪੰਜਾਬੀ ਸਿੰਘ ਕ੍ਰਿਪਾ ಕನ್ನಡ മലയാളം ગુજરાતી ଓଡ଼ିଆ বাংলা اردو 👍\n\u0000 <b>x</b>";
    const pdf = await sheetPdf({ heading: text, title: text, number: 7, isTest: true, madeAt: "30/12/2026", facts: [{ label: text, text }], sections: [{ title: text, rows: [{ label: text, text: text.repeat(20) }, { label: "Empty", text: null }] }], documents: [], fees: [] });
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  }, 30_000);
});
