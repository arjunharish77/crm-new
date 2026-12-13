"use client";
import { useId } from "react";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { PHONE_FORMATS, PHONE_FORMAT_EXAMPLES, type PhoneFormat } from "@/lib/phone-formats";

const LABELS: Record<PhoneFormat, string> = { DASHED: "Country code - number", E164: "International with +", DIGITS: "Country code and number (digits)", NATIONAL: "Number without country code", COUNTRY_CODE: "Country code with + only", COUNTRY_CODE_DIGITS: "Country code only (digits)", NATIONAL_DIAL: "National dialing format" };
export function PhoneFormatSelect({ value = "DASHED", onChange, label = "Phone output format" }: { value?: string; onChange: (value: PhoneFormat) => void; label?: string }) {
  const id = useId();
  return <div className="min-w-0 space-y-1.5">
    <Label htmlFor={id}>{label}</Label><Select value={value} onValueChange={onChange}><SelectTrigger id={id} className="w-full"><SelectValue /></SelectTrigger><SelectContent>{PHONE_FORMATS.map(format => <SelectItem key={format} value={format}>{LABELS[format]}</SelectItem>)}</SelectContent></Select>
    <p className="text-xs text-muted-foreground">Example: <span className="font-mono">{PHONE_FORMAT_EXAMPLES[PHONE_FORMATS.includes(value as PhoneFormat) ? value as PhoneFormat : "DASHED"]}</span></p>
  </div>;
}
