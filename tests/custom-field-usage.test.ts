import { describe, expect, it } from "vitest";
import { fieldValuesLine, namesField, permissionsNameField, recordOf, type NamedField } from "@/lib/custom-field-usage";

const city: NamedField = { id: "field-1", key: "city", record: "LEAD" };

describe("whether a setup names a field", () => {
  it("knows every way the CRM writes one", () => {
    for (const text of ['{"field":"customFields.city"}', '["custom:city"]', '["customField:city"]', '{"mapping":"lead.city"}', "Hello {{lead.city}}", "{{lead.customFields.city}}", '{"fieldId":"field-1"}', "customFields.city"]) {
      expect(namesField(text, city), text).toBe(true);
    }
  });
  it("takes no longer key, part of a word or plain text for it", () => {
    for (const text of ['"customFields.city_name"', '"customFields.capacity"', '"lead.city-2"', '"mylead.city"', '"label":"city"', "The city of dreams", '"opportunity.city"', "", null]) {
      expect(namesField(text, city), String(text)).toBe(false);
    }
  });
  it("takes the key alone only where a setup may hold it so", () => {
    expect(namesField('{"set":{"city":"Pune"}}', city, { bare: true })).toBe(true);
    expect(namesField("city", city, { bare: true })).toBe(true);
    expect(namesField('"capacity" "city_name"', city, { bare: true })).toBe(false);
  });
  it("leaves another record's field with the same key out when it is known what the setup is about", () => {
    expect(namesField('"customFields.city"', city, { record: "OPPORTUNITIES" })).toBe(false);
    expect(namesField('"customFields.city"', city, { record: "LEADS" })).toBe(true);
    expect(namesField('"city"', city, { record: "OPPORTUNITY", bare: true })).toBe(false);
    expect(namesField('"lead.city"', city, { record: "OPPORTUNITY" })).toBe(true);
  });
  it("is not confused by a key with special signs", () => {
    expect(namesField('"customFields.a.b"', { ...city, key: "a.b" })).toBe(true);
    expect(namesField('"customFields.axb"', { ...city, key: "a.b" })).toBe(false);
  });
});

describe("permissions", () => {
  it("name a field under any scope of its record", () => {
    expect(permissionsNameField({ leads: { city: "hidden" } }, city)).toBe(true);
    expect(permissionsNameField({ lead: { city: "readonly" } }, city)).toBe(true);
    expect(permissionsNameField({ opportunity: { city: "hidden" }, lead: { source: "hidden" } }, city)).toBe(false);
    expect(permissionsNameField({ "opportunity:type-1": { city: "hidden" } }, { ...city, record: "OPPORTUNITY" })).toBe(true);
    expect(permissionsNameField(null, city)).toBe(false);
  });
  it("reads a record type in any spelling", () => {
    expect([recordOf("leads"), recordOf("Opportunity"), recordOf("ACTIVITIES"), recordOf("task"), recordOf(null)]).toEqual(["LEAD", "OPPORTUNITY", "ACTIVITY", null, null]);
  });
});

describe("the words in the delete window", () => {
  it("says how many records have a value", () => {
    expect(fieldValuesLine(0, "LEAD")).toBe("No lead has a value in it.");
    expect(fieldValuesLine(1, "OPPORTUNITY")).toBe("1 opportunity has a value in it.");
    expect(fieldValuesLine(1240, "ACTIVITY")).toBe("1,240 activities have a value in it.");
  });
});
