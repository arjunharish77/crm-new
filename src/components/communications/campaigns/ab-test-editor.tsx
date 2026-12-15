"use client";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { SELECT_CLASS } from "@/components/communications/campaigns/audience-picker";
import {
  AB_SPLIT_ALL_PERCENT, AB_TEST_PERCENT_MAX, AB_TEST_PERCENT_MIN, AB_VARIANT_KEYS, AB_WINDOW_HOURS_MAX, AB_WINDOW_HOURS_MIN,
  type AbTestView, type AbVariantView,
} from "@/components/communications/campaigns/types";

// Communications P3 WP-3I (P3-Q10) in the composer: version A is the campaign's own subject, template and
// sender; B-E change any of them. The test share (10-50 %, or 100 % to split everyone), the comparison
// (clicks; opens, an estimate; or attributed conversions), the results window (4 hours to 7 days) and who
// picks the winner are fixed before sending. The automatic rule is labelled "not proof"; no significance
// is ever claimed.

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
      <legend className="text-sm font-medium">A/B test</legend>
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
                <select id={`${id}-${variant.key}-template`} className={SELECT_CLASS} value={variant.templateId ?? ""} disabled={disabled} onChange={(event) => setVariant(index, { templateId: event.target.value || null })}>
                  <option value="">Same as version A</option>
                  {templates.map((template) => <option key={template.id} value={template.id}>{template.label}</option>)}
                </select>
              </div>
              <div className="space-y-1">
                <label htmlFor={`${id}-${variant.key}-sender`} className="text-xs">Sender</label>
                <select id={`${id}-${variant.key}-sender`} className={SELECT_CLASS} value={variant.senderIdentityId ?? ""} disabled={disabled} onChange={(event) => setVariant(index, { senderIdentityId: event.target.value || null })}>
                  <option value="">Same as version A</option>
                  {senders.map((sender) => <option key={sender.id} value={sender.id}>{sender.label}</option>)}
                </select>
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
              <select id={`${id}-share`} className={SELECT_CLASS} value={splitAll ? "ALL" : "SHARE"} disabled={disabled} onChange={(event) => set({ testPercent: event.target.value === "ALL" ? AB_SPLIT_ALL_PERCENT : 20 })}>
                <option value="SHARE">A share; the rest get the chosen version later</option>
                <option value="ALL">Everyone, split evenly (no later send)</option>
              </select>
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
              <select id={`${id}-metric`} className={SELECT_CLASS} value={value.metric} disabled={disabled} onChange={(event) => set({ metric: event.target.value as AbTestView["metric"] })}>
                <option value="CLICKS">Unique clicks</option>
                <option value="OPENS">Unique opens (an estimate)</option>
                <option value="CONVERSIONS">Attributed conversions (attributed, not caused)</option>
              </select>
              {!trackingOn && value.metric !== "CONVERSIONS" ? <p className="text-xs text-status-warning-foreground">Turn tracking on to compare opens or clicks.</p> : null}
            </div>
            <div className="space-y-1.5">
              <label htmlFor={`${id}-window`} className="text-xs font-medium">Results window (hours, {AB_WINDOW_HOURS_MIN}–{AB_WINDOW_HOURS_MAX})</label>
              <Input id={`${id}-window`} type="number" min={AB_WINDOW_HOURS_MIN} max={AB_WINDOW_HOURS_MAX} value={value.windowHours} disabled={disabled} onChange={(event) => set({ windowHours: Math.round(Number(event.target.value) || AB_WINDOW_HOURS_MIN) })} />
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <label htmlFor={`${id}-rule`} className="text-xs font-medium">Who picks the version for the rest</label>
              <select id={`${id}-rule`} className={SELECT_CLASS} value={value.winnerRule} disabled={disabled} onChange={(event) => set({ winnerRule: event.target.value as AbTestView["winnerRule"] })}>
                <option value="MANUAL">You do, after looking at the results</option>
                <option value="HIGHEST_RATE">The highest rate at the end of the window (a rule, not proof)</option>
              </select>
              <p className="text-xs text-muted-foreground">Results show what happened in this send. They don&apos;t prove one version is better: differences this size can happen by chance.</p>
            </div>
          </div>
        </div>
      ) : null}
      {error ? <p id={`${id}-error`} className="text-xs text-destructive">{error}</p> : null}
    </fieldset>
  );
}
