"use client";

import { useEffect, useId, useState } from "react";
import { Check, ChevronsUpDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { apiFetch } from "@/lib/api";
import { loadPhoneParser, PHONE_COUNTRIES, phoneCountry, phoneEmitValue, phoneFieldState, type CountryCode } from "@/lib/phone-client";

export function PhoneCountrySelect({ value, onChange, disabled, id, internationalCode }: { value: CountryCode; onChange: (country: CountryCode) => void; disabled?: boolean; id?: string; internationalCode?: string | null }) {
  const [open, setOpen] = useState(false);
  const selected = PHONE_COUNTRIES.find(country => country.code === value)!;
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild><Button id={id} type="button" variant="outline" role="combobox" aria-label="Phone country code" aria-expanded={open} disabled={disabled} className="min-w-0 justify-between gap-2">
      <span className="truncate">{internationalCode ? `Intl (${internationalCode})` : `${selected.code} (${selected.dialCode})`}</span><ChevronsUpDown className="size-4 shrink-0" />
    </Button></PopoverTrigger>
    <PopoverContent className="w-72 p-0" align="start"><Command>
      <CommandInput placeholder="Search country or calling code…" /><CommandList><CommandEmpty>No country found.</CommandEmpty><CommandGroup>
        {PHONE_COUNTRIES.map(country => <CommandItem key={country.code} value={`${country.name} ${country.code} ${country.dialCode}`} onSelect={() => { onChange(country.code); setOpen(false); }}>
          <Check className={`size-4 ${country.code === value ? "opacity-100" : "opacity-0"}`} /><span className="flex-1">{country.name}</span><span>{country.dialCode}</span>
        </CommandItem>)}
      </CommandGroup></CommandList>
    </Command></PopoverContent>
  </Popover>;
}

export function PhoneInput({ value, onChange, defaultCountry, id, disabled, ...props }: Omit<React.ComponentProps<typeof Input>, "value" | "onChange" | "defaultValue"> & {
  value: string; onChange: (value: string) => void; defaultCountry?: CountryCode;
}) {
  const generatedId = useId();
  const [country, setCountry] = useState<CountryCode>(defaultCountry ?? "IN");
  const [loaded, setLoaded] = useState(!!defaultCountry);
  const [loadError, setLoadError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [openNumber, setOpenNumber] = useState("");
  const [internationalCode, setInternationalCode] = useState<string | null>(null);
  const [lib, setLib] = useState<Awaited<ReturnType<typeof loadPhoneParser>> | null>(null);
  // The parser is a separate chunk; until it arrives typing works and the server parses the value.
  // A failed fetch is retried with a growing delay (a few times); the typed or stored value stays visible meanwhile.
  useEffect(() => {
    let cancelled = false; let timer: ReturnType<typeof setTimeout> | undefined;
    const load = (tries: number) => loadPhoneParser().then(next => { if (!cancelled) setLib(next); }).catch(() => { if (!cancelled && tries < 4) timer = setTimeout(() => load(tries + 1), 1000 * 2 ** tries); });
    load(0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, []);
  const parse = (text: string, from: CountryCode) => {
    if (!lib) return null;
    try { return lib.parsePhoneNumberWithError(text, { defaultCountry: from }); } catch { return null; }
  };
  useEffect(() => {
    if (defaultCountry) { setCountry(defaultCountry); setLoaded(true); return; }
    const controller = new AbortController();
    setLoadError(false);
    apiFetch("/settings/phone", { signal: controller.signal }).then(data => { setCountry(phoneCountry(data.defaultPhoneCountry)); setLoaded(true); }).catch(() => { if (!controller.signal.aborted) setLoadError(true); });
    return () => controller.abort();
  }, [defaultCountry, attempt]);
  useEffect(() => {
    if (!loaded) return;
    if (!value) { setOpenNumber(""); return; }
    const state = phoneFieldState(lib, value, country);
    if (state.country) setCountry(state.country);
    setInternationalCode(state.internationalCode);
    setOpenNumber(state.number);
    if (state.normalized && value !== state.normalized) onChange(state.normalized);
  }, [value, loaded, lib]); // country is intentionally not a dependency: changing it must preserve the typed national digits.
  const emit = (nextCountry: CountryCode, digits: string, countryChanged = false) => {
    setCountry(nextCountry); setOpenNumber(digits);
    if (countryChanged) setInternationalCode(null);
    const dial = !countryChanged && internationalCode ? internationalCode : PHONE_COUNTRIES.find(item => item.code === nextCountry)!.dialCode;
    onChange(phoneEmitValue(lib, dial, digits, nextCountry));
  };
  return <div className="min-w-0 space-y-1"><div className="flex min-w-0 gap-2">
    <PhoneCountrySelect value={country} internationalCode={internationalCode} disabled={disabled || !loaded} onChange={next => emit(next, openNumber, true)} />
    <span className="self-center text-muted-foreground" aria-hidden="true">-</span>
    <Input {...props} id={id ?? generatedId} disabled={disabled || !loaded} type="tel" inputMode="tel" autoComplete="tel-national" className="min-w-0 flex-1" aria-label={props["aria-label"] ?? "Phone number"} value={openNumber} onChange={event => {
      const next = event.target.value;
      if (/^\s*(\+|00)/.test(next)) {
        const parsed = parse(next.trim().replace(/^00/, "+"), country);
        if (!lib) { setOpenNumber(next); onChange(phoneEmitValue(null, "", next, country)); return; }
        if (parsed) { setCountry(parsed.country ?? country); setInternationalCode(parsed.country ? null : `+${parsed.countryCallingCode}`); setOpenNumber(parsed.nationalNumber); onChange(parsed.number); return; }
      }
      emit(country, next);
    }} />
  </div>{loadError && <p role="alert" className="text-xs text-destructive">Could not load the workspace phone country. <button type="button" className="underline" onClick={() => setAttempt(value => value + 1)}>Retry</button></p>}</div>;
}
