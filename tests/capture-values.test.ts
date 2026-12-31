import { describe, expect, it } from "vitest";
import { closingDay, storable, storableJson } from "@/lib/capture/values";

describe("a closing date as somebody else's system wrote it", () => {
  const read = (texts: string[], dayFirst = true) => texts.map((text) => closingDay(text, dayFirst));
  it("takes whole dates", () => {
    expect(read(["2027-03-05", "2027-03-05T10:00:00Z", "2027/3/5", "5 March 2027", "March 5, 2027", "5th Mar 2027", "Fri, 05 Mar 2027 10:00:00 GMT"])).toEqual(
      ["2027-03-05", "2027-03-05T10:00:00Z", "2027-03-05", "2027-03-05", "2027-03-05", "2027-03-05", "2027-03-05T10:00:00.000Z"]);
  });
  it("refuses what isn't one", () => {
    expect(read(["March 2027", "2027-03", "Intake 2027", "2027-02-30", "31 April 2027", "2027-03-05 at noon", "soon", "5", "05/03/27", ""])).toEqual(Array(10).fill(null));
  });
  it("reads slashes day first from a source, and month first from the API", () => {
    expect(read(["05/03/2027", "31-12-2026", "5.3.2027", "05/03/2027 10:30", "12/31/2026"])).toEqual(["2027-03-05", "2026-12-31", "2027-03-05", "2027-03-05", null]);
    expect(read(["12/31/2026", "31/12/2026", "02/30/2027"], false)).toEqual(["12/31/2026", null, null]);
  });
});

it("takes out only what the database refuses", () => {
  expect(storable("a\0b \ud83d \u{1F600} é")).toBe("ab  \u{1F600} é");
  expect(storableJson([{ value: "x\0", list: ["\ude00y"], none: null, count: 2 }])).toBe('[{"value":"x","list":["y"],"none":null,"count":2}]');
});
