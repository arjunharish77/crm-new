import { describe, expect, it } from "vitest";
import { readCategoryConfig, type CategoryConfig } from "@/lib/internal-tickets/category";
import { pickHandler, type Candidate } from "@/lib/server/internal-tickets/share-out";

const sharing = (value: Partial<CategoryConfig["sharing"]>) => ({ ...readCategoryConfig({}).sharing, ...value });
const person = (id: string, more: Partial<Candidate> = {}): Candidate => ({ id, name: id, available: true, skills: [], weight: 1, open: 0, credit: 0, lastAt: null, ...more });
/** Gives out tickets one after the other, as the database keeps score. */
function giveOut(people: Candidate[], count: number, rules: CategoryConfig["sharing"]) {
  const got: string[] = [];
  let team = people;
  for (let turn = 1; turn <= count; turn++) {
    const picked = pickHandler(team, rules, []);
    got.push(picked.person!.id);
    team = team.map((entry) => ({ ...entry, credit: picked.credits.get(entry.id) ?? entry.credit, ...(entry.id === picked.person!.id ? { open: entry.open + 1, lastAt: new Date(turn * 60_000) } : {}) }));
  }
  return got;
}

describe("who a ticket goes to", () => {
  const team = [person("anil"), person("bina"), person("charu")];

  it("takes turns, whoever waited longest first", () => {
    expect(giveOut(team, 7, sharing({}))).toEqual(["anil", "bina", "charu", "anil", "bina", "charu", "anil"]);
    expect(pickHandler([person("anil", { lastAt: "2026-12-29T10:00:00Z" }), person("bina", { lastAt: "2026-12-29T09:00:00Z" })], sharing({}), []).person?.id).toBe("bina");
  });
  it("gives it to whoever has the fewest open tickets, and takes turns when equal", () => {
    const rules = sharing({ method: "FEWEST_OPEN" });
    expect(pickHandler([person("anil", { open: 3 }), person("bina", { open: 1 }), person("charu", { open: 2 })], rules, []).person?.id).toBe("bina");
    expect(giveOut([person("anil", { open: 2 }), person("bina")], 4, rules)).toEqual(["bina", "bina", "anil", "bina"]);
  });
  it("keeps to the shares over 20 tickets, without giving anybody theirs all at once", () => {
    const got = giveOut([person("anil", { weight: 3 }), person("bina", { weight: 1 }), person("charu", { weight: 1 })], 20, sharing({ method: "WEIGHTED" }));
    expect(["anil", "bina", "charu"].map((id) => got.filter((entry) => entry === id).length)).toEqual([12, 4, 4]);
    for (let start = 0; start < 20; start += 5) expect(got.slice(start, start + 5).filter((id) => id === "anil"), `tickets ${start + 1} to ${start + 5}`).toHaveLength(3);
  });
  it("goes to the people with the skill, or to everyone when nobody has it", () => {
    const skilled = [person("anil"), person("bina", { skills: ["Refunds"] }), person("charu", { skills: ["refunds"] })];
    const rules = sharing({ method: "SKILL", skill: "refunds" });
    expect(giveOut(skilled, 3, rules)).toEqual(["bina", "charu", "bina"]);
    expect(pickHandler(team, rules, [])).toMatchObject({ person: { id: "anil" }, why: "PICKED_WITHOUT_SKILL" });
  });
  it("leaves out people who are away, unless the category says otherwise", () => {
    const away = [person("anil", { available: false }), person("bina")];
    expect(pickHandler(away, sharing({}), []).person?.id).toBe("bina");
    expect(pickHandler(away, sharing({ onlyAvailable: false }), []).person?.id).toBe("anil");
    expect(pickHandler([away[0]], sharing({}), [])).toMatchObject({ person: null, why: "NOBODY" });
    expect(pickHandler([], sharing({}), [])).toMatchObject({ person: null, why: "NOBODY" });
  });
  it("never gives it to whoever it was raised by or for, unless they are the whole team as it is raised", () => {
    expect(pickHandler(team, sharing({}), ["anil", "bina"]).person?.id).toBe("charu");
    expect(pickHandler([team[0]], sharing({}), ["anil", null])).toMatchObject({ person: null, why: "NOBODY" });
    expect(pickHandler([team[0]], sharing({}), ["anil", null], null, true).person?.id).toBe("anil");
    expect(pickHandler(team, sharing({}), ["anil", "bina"], null, true).person?.id).toBe("charu");
    // Their colleague is only away: it waits, and doesn't come back to them.
    expect(pickHandler([team[0], person("bina", { available: false })], sharing({}), ["anil"])).toMatchObject({ person: null, why: "NOBODY" });
  });
  it("gives it to nobody when the team picks its own", () => expect(pickHandler(team, sharing({ method: "NONE" }), [])).toMatchObject({ person: null, why: "BY_HAND" }));
  it("doesn't change the list it was given", () => {
    const before = structuredClone(team);
    for (const method of ["TURNS", "FEWEST_OPEN", "WEIGHTED"] as const) pickHandler(team, sharing({ method }), []);
    expect(team).toEqual(before);
  });
});

describe("assigned to one's own team", () => {
  const team = [person("anil"), person("bina")];
  it("goes to somebody else, and waits for them when they are away", () => {
    expect(pickHandler(team, sharing({}), [], "anil").person?.id).toBe("bina");
    expect(pickHandler([team[0], person("bina", { available: false })], sharing({}), [], "anil")).toMatchObject({ person: null, why: "NOBODY" });
  });
  it("comes back only when the team has nobody else", () => {
    expect(pickHandler([team[0]], sharing({}), [], "anil").person?.id).toBe("anil");
    expect(pickHandler(team, sharing({}), ["bina"], "anil").person?.id).toBe("anil");
  });
});
