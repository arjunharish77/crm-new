import { describe, expect, it } from "vitest";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import { canUseApplications } from "@/lib/application-access";
import { DEFAULT_SECURITY_POLICY } from "@/lib/server/security-policy";
import { checkDemoPassword, DEMO_ROLE_PERMISSIONS, demoPeopleSpec } from "../scripts/demo/people";
import { DEFAULT_DEMO_PASSWORD, DEMO_WORKSPACE } from "../scripts/demo/config";
import { istAt, istPast } from "../scripts/demo/db";

const actor = (key: keyof typeof DEMO_ROLE_PERMISSIONS) => ({ id: "u", tenantId: "t", role: { permissions: DEMO_ROLE_PERMISSIONS[key] } });

describe("demo people", () => {
  it("six people with unique addresses on the reserved demo domain", () => {
    const people = demoPeopleSpec(DEMO_WORKSPACE);
    expect(people.map((person) => person.key)).toEqual(["admin", "head", "senior", "priya", "arjun", "partner"]);
    expect(new Set(people.map((person) => person.email)).size).toBe(6);
    expect(people.every((person) => person.email.endsWith("@unnati-demo.example"))).toBe(true);
    expect(people.every((person) => /^\+91[6-9]\d{9}$/.test(person.phone))).toBe(true);
  });
  it("only the admin is a workspace admin; the head sees all records", () => {
    for (const key of ["head", "senior", "counsellor", "partner"] as const) expect(isTenantAdminPermissions(DEMO_ROLE_PERMISSIONS[key])).toBe(false);
    expect(DEMO_ROLE_PERMISSIONS.head.recordAccess).toBe("ALL");
    expect(DEMO_ROLE_PERMISSIONS.senior.recordAccess).toBe("TEAM");
    expect(DEMO_ROLE_PERMISSIONS.counsellor.recordAccess).toBe("OWN");
    expect(DEMO_ROLE_PERMISSIONS.partner.isPartnerRole).toBe(true);
  });
  it("counsellors start applications, the head manages them, the partner can't", () => {
    expect(canUseApplications(actor("counsellor"), "create")).toBe(true);
    expect(canUseApplications(actor("counsellor"), "manage")).toBe(false);
    expect(canUseApplications(actor("head"), "manage")).toBe(true);
    expect(canUseApplications(actor("partner"), "read")).toBe(false);
  });
  it("the default password passes the default policy; a weak one doesn't", () => {
    expect(checkDemoPassword(DEFAULT_DEMO_PASSWORD, DEFAULT_SECURITY_POLICY)).toEqual([]);
    expect(checkDemoPassword("demo", DEFAULT_SECURITY_POLICY).length).toBeGreaterThan(0);
  });
  it("istAt gives the IST wall-clock time", () => {
    const value = new Date(istAt(0, 10, 30));
    expect((value.getUTCHours() * 60 + value.getUTCMinutes())).toBe(5 * 60); // 10:30 IST = 05:00 UTC
  });
  it("istPast never gives a time that is still to come, and keeps the order of the day", () => {
    const today = [9, 12, 19, 23].map((hour) => new Date(istPast(0, hour, 59)).getTime());
    expect(Math.max(...today)).toBeLessThanOrEqual(Date.now());
    expect([...today].sort((a, b) => a - b)).toEqual(today);
    expect(istPast(3, 9, 5)).toBe(istAt(3, 9, 5));
  });
});
