import { formFieldType } from "@/lib/custom-field-types";
import { isContactKey } from "@/lib/server/mcp/hide";

/** Whether a custom field holds a phone number or an address: by its type, or a text field that says so by its name. */
export const isContactField = ({ key, label, type }: { key: string; label: string; type: string }): boolean =>
  ["PHONE", "EMAIL"].includes(String(type).toUpperCase()) || (["TEXT", "TEXTAREA", "NUMBER"].includes(formFieldType(type)) && [key, label].some(isContactKey));
