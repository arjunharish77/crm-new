"use client";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { OptionSelect } from "@/components/communications/shared/option-select";
import {
  AB_SPLIT_ALL_PERCENT, AB_TEST_PERCENT_MAX, AB_TEST_PERCENT_MIN, AB_VARIANT_KEYS, AB_WINDOW_HOURS_MAX, AB_WINDOW_HOURS_MIN,
  type AbTestView, type AbVariantView,
} from "@/components/communications/campaigns/types";

// Communications P3 WP-3I (P3-Q10) in the composer: version A is the campaign's own subject, template and
// sender; B-E change any of them. The test share (10-50 %, or 100 % to split everyone), the comparison
// (clicks; opens, an estimate; or attributed conversions), the results window (4 hours to 7 days) and who
// picks the winner are fixed before sending. The automatic rule is labelled "not proof"; no significance
// is ever claimed.
// UI audit 2026-12-16 (CA-11): the shared Select instead of native selects.

export type Option = { id: string; label: string };

export function defaultAbTest(subject: string): AbTestView {
  return { variants: [{ key: "B", subject: subject || "", templateId: null, senderIdentityId: null }], testPercent: 20, metric: "CLICKS", windowHours: 24, winnerRule: "MANUAL" };
}

export function AbTestEditor({ id, value, onChange, templates, senders, trackingOn, recurring, error, disabled }: {
  id: string;
  value: AbTestView | null;
  onChange: (value: AbTestView | null) => void;
  templates: Option[];
  senders: Option[];
  trackingOn: boolean;
  recurring: boolean;
  error?: string | null;
  disabled?: boolean;
}) {
  const enabled = !!value;
  const set = (patch: Partial<AbTestView>) => value && onChange({ ...value, ...patch });
  const setVariant = (index: number, patch: Partial<AbVariantView>) => value && onChange({ ...value, variants: value.variants.map((variant, i) => (i === index ? { ...variant, ...patch } : variant)) });
  const addVariant = () => {
    if (!value || value.variants.length >= AB_VARIANT_KEYS.length - 1) return;
    const key = AB_VARIANT_KEYS[value.variants.length + 1] as AbVariantView["key"];
    onChange({ ...value, variants: [...value.variants, { key, subject: value.variants[value.variants.length - 1]?.subject ?? "", templateId: null, senderIdentityId: null }] });
  };
  const removeVariant = () => value && value.variants.length > 1 && onChange({ ...value, variants: value.variants.slice(0, -1) });
  const splitAll = value?.testPercent === AB_SPLIT_ALL_PERCENT;
  return (
    <fieldset className="space-y-3" id={id} aria-describedby={error ? `${id}-error` : undefined}>
      {/* The section it sits in is titled "A/B test", so the group's own name is for screen readers. */}
      <legend className="sr-only">A/B test</legend>
      <label className="inline-flex items-start gap-2 text-sm">
        <Checkbox checked={enabled} disabled={disabled} onCheckedChange={(checked) => onChange(checked === true ? (value ?? defaultAbTest("")) : null)} />
        <span>Test different versions of this email</span>
      </label>
      {value ? (
        <div className="space-y-3 rounded-lg border p-3">
          <p className="text-xs text-muted-foreground">Version A is the subject, template and sender above. Each version below must differ in at least one of them.</p>
          {value.variants.map((variant, index) => (
            <fieldset key={variant.key} className="grid gap-2 rounded-md border p-2 sm:grid-cols-3">
              <legend className="px-1 text-xs font-medium">Version {variant.key}</legend>
              <div className="space-y-1">
                <label htmlFor={`${id}-${variant.key}-subject`} className="text-xs">Subject</label>
                <Input id={`${id}-${variant.key}-subject`} value={variant.subject} maxLength={998} disabled={disabled} onChange={(event) => setVariant(index, { subject: event.target.value })} />
              </div>
              <div className="space-y-1">
                <label htmlFor={`${id}-${variant.key}-template`} className="text-xs">Template</label>
                <OptionSelect id={`${id}-${variant.key}-template`} value={variant.templateId ?? ""} disabled={disabled} onValueChange={(next) => setVariant(index, { templateId: next || null })}
                  emptyLabel="Same as version A" options={templates.map((template) => ({ value: template.id, label: template.label }))} />
              </div>
              <div className="space-y-1">
                <label htmlFor={`${id}-${variant.key}-sender`} className="text-xs">Sender</label>
                <OptionSelect id={`${id}-${variant.key}-sender`} value={variant.senderIdentityId ?? ""} disabled={disabled} onValueChange={(next) => setVariant(index, { senderIdentityId: next || null })}
                  emptyLabel="Same as version A" options={senders.map((sender) => ({ value: sender.id, label: sender.label }))} />
              </div>
            </fieldset>
          ))}
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" size="sm" onClick={addVariant} disabled={disabled || value.variants.length >= AB_VARIANT_KEYS.length - 1}>Add a version</Button>
            <Button type="button" variant="ghost" size="sm" onClick={removeVariant} disabled={disabled || value.variants.length <= 1}>Remove the last version</Button>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor={`${id}-share`} className="text-xs font-medium">Who gets the test</label>
              <OptionSelect id={`${id}-share`} value={splitAll ? "ALL" : "SHARE"} disabled={disabled} onValueChange={(next) => set({ testPercent: next === "ALL" ? AB_SPLIT_ALL_PERCENT : 20 })}
                options={[{ value: "SHARE", label: "A share; the rest get the chosen version later" }, { value: "ALL", label: "Everyone, split evenly (no later send)" }]} />
              {recurring && !splitAll ? <p className="text-xs text-status-warning-foreground">A repeating campaign can only split everyone: there is no later send for a winner.</p> : null}
            </div>
            {!splitAll ? (
              <div className="space-y-1.5">
                <label htmlFor={`${id}-percent`} className="text-xs font-medium">Test share ({AB_TEST_PERCENT_MIN}–{AB_TEST_PERCENT_MAX} %)</label>
                <Input id={`${id}-percent`} type="number" min={AB_TEST_PERCENT_MIN} max={AB_TEST_PERCENT_MAX} value={value.testPercent} disabled={disabled} onChange={(event) => set({ testPercent: Math.round(Number(event.target.value) || AB_TEST_PERCENT_MIN) })} />
              </div>
            ) : null}
            <div className="space-y-1.5">
              <label htmlFor={`${id}-metric`} className="text-xs font-medium">Compare by</label>
              <OptionSelect id={`${id}-metric`} value={value.metric} disabled={disabled} onValueChange={(next) => set({ metric: next as AbTestView["metric"] })}
                options={[{ value: "CLICKS", label: "Unique clicks" }, { value: "OPENS", label: "Unique opens (an estimate)" }, { value: "CONVERSIONS", label: "Attributed conversions (attributed, not caused)" }]} />
              {!trackingOn && value.metric !== "CONVERSIONS" ? <p className="text-xs text-status-warning-foreground">Turn tracking on to compare opens or clicks.</p> : null}
            </div>
            <div className="space-y-1.5">
              <label htmlFor={`${id}-window`} className="text-xs font-medium">Results window (hours, {AB_WINDOW_HOURS_MIN}–{AB_WINDOW_HOURS_MAX})</label>
              <Input id={`${id}-window`} type="number" min={AB_WINDOW_HOURS_MIN} max={AB_WINDOW_HOURS_MAX} value={value.windowHours} disabled={disabled} onChange={(event) => set({ windowHours: Math.round(Number(event.target.value) || AB_WINDOW_HOURS_MIN) })} />
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <label htmlFor={`${id}-rule`} className="text-xs font-medium">Who picks the version for the rest</label>
              <OptionSelect id={`${id}-rule`} value={value.winnerRule} disabled={disabled} onValueChange={(next) => set({ winnerRule: next as AbTestView["winnerRule"] })}
                options={[{ value: "MANUAL", label: "You do, after looking at the results" }, { value: "HIGHEST_RATE", label: "The highest rate at the end of the window (a rule, not proof)" }]} />
              <p className="text-xs text-muted-foreground">Results show what happened in this send. They don&apos;t prove one version is better: differences this size can happen by chance.</p>
            </div>
          </div>
        </div>
      ) : null}
      {error ? <p id={`${id}-error`} className="text-xs text-destructive">{error}</p> : null}
    </fieldset>
  );
}
