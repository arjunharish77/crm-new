// What the browser may fill in for a public form field, so people don't retype their own details.
// Only for the person's own fields: a field of an opportunity or an activity never gets a hint.
const HINTS: Record<string, string> = {
  name: "name", fullname: "name", firstname: "given-name", lastname: "family-name",
  email: "email", emailaddress: "email", phone: "tel", mobile: "tel", phonenumber: "tel",
  company: "organization", companyname: "organization", organization: "organization", organisation: "organization",
  jobtitle: "organization-title", address: "street-address", streetaddress: "street-address",
  city: "address-level2", state: "address-level1", country: "country-name",
  pincode: "postal-code", postalcode: "postal-code", postcode: "postal-code", zipcode: "postal-code", zip: "postal-code",
  dateofbirth: "bday", dob: "bday", website: "url",
};

export function formAutofillHint(field: { mapping?: string; label?: string; sourceModule?: string; module?: string }, kind: string): string | undefined {
  const mapping = String(field.mapping ?? "");
  const [module, key] = mapping.includes(".") && !mapping.startsWith("customFields.") ? [mapping.split(".")[0], mapping.slice(mapping.indexOf(".") + 1)] : ["", mapping];
  const owner = (module || field.sourceModule || field.module || "lead").toLowerCase();
  if (owner !== "lead") return undefined;
  if (kind === "email") return "email";
  const plain = (value: unknown) => String(value ?? "").replace(/^customFields\./, "").toLowerCase().replace(/[^a-z]/g, "");
  return HINTS[plain(key)] ?? HINTS[plain(field.label)];
}
