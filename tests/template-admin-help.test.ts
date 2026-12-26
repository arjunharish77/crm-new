import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TEMPLATE_ASSIGN_HINT, TEMPLATE_FIELD_RULES_HELP } from "@/lib/template-fields";
import { isFieldHidden } from "@/lib/server/record-privacy";

const read = (file: string) => readFileSync(file, "utf8");

// Owner decision 6 (25 Dec 2026): a permission template's field rules apply to whoever has the template,
// workspace admins included. The behaviour is kept; the screens now say so.
describe("a permission template applies to admins too", () => {
  it("is still how the server decides (no behaviour change)", () => {
    const template = { name: "Phone masked", permissions: { fieldPermissions: { lead: { phone: "hidden" } } } };
    const admin = { id: "a", tenantId: "t", isTenantAdmin: true, role: { permissions: { modules: { admin: "full" } } }, permissionTemplates: [template] };
    const adminWithout = { ...admin, permissionTemplates: [] };
    expect(isFieldHidden(admin as any, "leads", "phone")).toBe(true);
    expect(isFieldHidden(adminWithout as any, "leads", "phone")).toBe(false);
  });

  it("says so in plain words, once where the rules are set and once where a template is given", () => {
    for (const text of [TEMPLATE_FIELD_RULES_HELP, TEMPLATE_ASSIGN_HINT]) {
      expect(text).toMatch(/hidden and read-only fields/i);
      expect(text).toMatch(/workspace admins too\.$/);
      expect(text.length).toBeLessThan(110);
      expect(text).not.toMatch(/tenant|permission set|RBAC|override/i);
    }
  });

  it("the template window shows it beside the fields, tied to them for screen readers", () => {
    const source = read("src/app/dashboard/settings/access/roles/templates-panel.tsx");
    expect(source).toContain('<p id="pt-fields-help" className="text-xs text-muted-foreground">{TEMPLATE_FIELD_RULES_HELP}</p>');
    expect(source).toContain('aria-labelledby="pt-fields-heading" aria-describedby="pt-fields-help"');
    // It sits inside the Fields part, before the list of fields.
    expect(source.indexOf("pt-fields-help")).toBeGreaterThan(source.indexOf('id="pt-fields-heading"'));
    expect(source.indexOf('<p id="pt-fields-help"')).toBeLessThan(source.indexOf("visibleFields.map((field) =>"));
  });

  it.each([
    ["src/app/dashboard/settings/access/roles/role-dialog.tsx", 'id="role-template-hint"', 'aria-describedby="role-template-hint"'],
    ["src/app/dashboard/settings/access/users/edit-user-dialog.tsx", "hint={TEMPLATE_ASSIGN_HINT}", 'aria-describedby="edit-permission-template-override-hint"'],
    ["src/app/dashboard/settings/access/users/invite-user-dialog.tsx", "hint={TEMPLATE_ASSIGN_HINT}", 'aria-describedby="invite-permission-template-override-hint"'],
  ])("%s shows the hint where a template is chosen", (file, shown, described) => {
    const source = read(file);
    expect(source).toContain('import { TEMPLATE_ASSIGN_HINT } from "@/lib/template-fields";');
    expect(source).toContain(shown);
    expect(source).toContain(described);
    expect(source.match(/TEMPLATE_ASSIGN_HINT/g)).toHaveLength(2);
  });
});
