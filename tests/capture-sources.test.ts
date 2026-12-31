import { describe, expect, it } from "vitest";
import { googleLead } from "@/lib/capture/google-lead";
import { applyMatching, endOfPart, flatFields, guessTarget, LEAVE_OUT, matchFields, readSourceSettings, rowsOfTable, sourceSettings, targetFields } from "@/lib/capture/sources";
import { LEAD_CAPTURE_FIELDS, OPPORTUNITY_CAPTURE_FIELDS } from "@/lib/capture/rules";
import { agencyBody } from "@/lib/server/capture/agency-system";

const lead = [...LEAD_CAPTURE_FIELDS, { key: "custom:city", label: "City" }, { key: "custom:course", label: "Course" }];
const both = targetFields(lead, [...OPPORTUNITY_CAPTURE_FIELDS, { key: "custom:course", label: "Course" }, { key: "custom:intake", label: "Intake" }]);
const leadOnly = targetFields(lead, null);

describe("where a sender's field goes", () => {
  it("knows the usual names, however they are written", () => {
    expect(["Mobile No.", "mobile_no", "PHONE NUMBER", "phone"].map((name) => guessTarget(name, leadOnly))).toEqual(["phone", "phone", "phone", "phone"]);
    expect(["Student Name", "E-mail", "Email ID", "First name", "surname", "Remarks", "Lead ID"].map((name) => guessTarget(name, leadOnly))).toEqual(["name", "email", "email", "firstName", "lastName", "note", "externalId"]);
  });
  it("finds a custom field by its name, and asks when two have it", () => {
    expect(guessTarget("city", leadOnly)).toBe("custom:city");
    expect(guessTarget("Course", leadOnly)).toBe("custom:course");
    expect(guessTarget("Course", both)).toBeNull();
    expect(guessTarget("Intake", both)).toBe("opportunity:custom:intake");
    expect(guessTarget("???", both)).toBeNull();
  });
  it("never takes a sender's own status, source or owner for the CRM's", () => {
    expect(["Status", "Lead Source", "Source", "Owner"].map((name) => guessTarget(name, leadOnly))).toEqual([null, null, null, null]);
  });
  it("puts the admin's choice first and never guesses a field that is taken", () => {
    const settings = sourceSettings.parse({ mapping: [{ from: "Alternate", to: "phone" }, { from: "junk", to: LEAVE_OUT }, { from: "gone", to: "custom:deleted" }] });
    expect(matchFields(["alternate", "Mobile", "Junk", "gone"], settings, leadOnly)).toEqual([
      { from: "alternate", to: "phone", guessed: false }, { from: "Mobile", to: null, guessed: false }, { from: "Junk", to: LEAVE_OUT, guessed: false }, { from: "gone", to: null, guessed: false }]);
  });
});

describe("what was sent, as a lead and an opportunity", () => {
  it("joins the names, keeps notes and says what went nowhere", () => {
    const settings = sourceSettings.parse({ makes: "BOTH", typeId: "t", mapping: [{ from: "Programme", to: "opportunity:custom:course" }], fixed: [{ to: "custom:city", value: "Pune" }] });
    expect(applyMatching({ "First Name": "Asha", "Last Name": "Rao", Mobile: "9800000001", City: "Delhi", Programme: "MBA", Remarks: "Call after 5", Weather: "Sunny", "Lead ID": "A-7" }, settings, both)).toEqual({
      lead: { name: "Asha Rao", phone: "9800000001", customFields: { city: "Pune" } }, opportunity: { customFields: { course: "MBA" } }, note: "Remarks: Call after 5", campaign: null, externalId: "A-7", unmatched: ["Weather"] });
  });
  it("flattens what systems post", () => {
    expect(flatFields({ lead: { name: " Asha ", tags: ["a", "b"], extra: { deep: { deeper: { no: 1 } } } }, fields: [{ name: "City", value: "Pune" }, { label: "Marks", values: ["71"] }], empty: "", none: null, ok: true })).toEqual({ "lead.name": "Asha", "lead.tags": "a, b", City: "Pune", Marks: "71", ok: "true" });
  });
  it("can't be made to grow without end", () => {
    expect(Object.keys(flatFields(Object.fromEntries(Array.from({ length: 1000 }, (_, at) => [`f${at}`, "x"])))).length).toBe(200);
  });
  it("reads settings it can't understand as the ones at the start", () => {
    expect(readSourceSettings({ makes: "SOMETHING" }).makes).toBe("LEAD");
    expect(readSourceSettings(null).assign).toEqual({ to: "RULES", id: null });
  });
});

describe("the rows of a file", () => {
  it("finds the heading under a title, names empty and repeated columns, keeps the sheet's row numbers", () => {
    const { columns, rows } = rowsOfTable([["Leads of March"], ["Name", "Phone", "Phone", null], ["Asha", 9800000001, "", "x"], [null, null], ["Ben", "", "98", null]]);
    expect(columns).toEqual(["Name", "Phone", "Phone (2)", "Column 4"]);
    expect(rows).toEqual([{ number: 3, values: { Name: "Asha", Phone: "9800000001", "Column 4": "x" } }, { number: 5, values: { Name: "Ben", "Phone (2)": "98" } }]);
  });
  it("sends a big file in parts the server takes", () => {
    const small = Array.from({ length: 1200 }, (_, at) => ({ number: at, values: { Name: "A" } }));
    expect([endOfPart(small, 0), endOfPart(small, 500), endOfPart(small, 1000)]).toEqual([500, 1000, 1200]);
    const big = Array.from({ length: 10 }, (_, at) => ({ number: at, values: { Notes: "अ".repeat(300_000) } }));
    expect([endOfPart(big, 0), endOfPart(big, 9), endOfPart([{ number: 1, values: { Notes: "x".repeat(3_000_000) } }], 0)]).toEqual([2, 10, 1]);
  });
  it("copes with nothing", () => { expect(rowsOfTable([])).toEqual({ columns: [], rows: [] }); });
});

describe("a lead from Google Ads", () => {
  const body = `{"lead_id":"TeSter-123","user_column_data":[{"column_name":"Full Name","string_value":"Asha","column_id":"FULL_NAME"},{"string_value":"+919800000001","column_id":"PHONE_NUMBER"},{"column_name":"Which course?","string_value":"MBA","column_id":"which_course"}],"api_version":"1.0","form_id":40000000000000001,"campaign_id":12345678901234567890,"google_key":"k","is_test":true}`;
  it("reads fields, campaign and long numbers exactly", () => {
    expect(googleLead(body)).toEqual({ key: "k", externalId: "TeSter-123", values: { "Full name": "Asha", "Phone number": "+919800000001", "Which course?": "MBA" }, campaign: { campaignId: "12345678901234567890", formId: "40000000000000001" }, test: true });
  });
  it("refuses anything else", () => {
    expect([googleLead("{"), googleLead("[]"), googleLead("{}"), googleLead(`{"lead_id":"1"}`)]).toEqual([null, null, null, null]);
  });
});

describe("a lead from an agency's system", () => {
  const plain = new Headers({ "content-type": "application/json" });
  it("takes the key from a header or the body and never keeps it as a field", () => {
    expect(agencyBody(`{"key":"abc","name":"Asha"}`, plain)).toEqual({ key: "abc", values: { name: "Asha" } });
    expect(agencyBody(`{"api_key":"abc","name":"Asha"}`, new Headers({ authorization: "Bearer xyz" }))).toEqual({ key: "xyz", values: { name: "Asha" } });
    expect(agencyBody("name=Asha&course=MBA&course=BBA&key=abc", new Headers({ "content-type": "application/x-www-form-urlencoded; charset=utf-8" }))).toEqual({ key: "abc", values: { name: "Asha", course: "MBA, BBA" } });
  });
  it("takes one lead at a time", () => { expect(agencyBody(`[{"name":"Asha"}]`, plain)).toBeNull(); expect(agencyBody("name", plain)).toBeNull(); });
});
