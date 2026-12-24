"use client";
import { Plus, RotateCcw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectItem } from "@/components/ui/select";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import {
  CALL_UPDATE_FIELDS, CALL_UPDATE_FIELD_LABELS, CRM_CALL_STATUSES, CRM_CALL_STATUS_LABELS, DEFAULT_CALL_UPDATE_FIELD_MAP,
  type CallUpdateField, type CallUpdateFieldMap, type StatusMapping,
} from "@/lib/telephony-config";
import {
  addStatusMapping, duplicateFieldNames, isCrmCallStatus, removeStatusMapping, resetFieldMap, resetStatusMappings, setFieldName, setStatusTarget, setStatusWord, statusRowProblems,
} from "./custom-connector-helpers";

// Provider field -> CRM field. Each row reads "<CRM field> is sent by the dialler as <name>".
export function FieldMappingEditor({ map, onChange }: { map: CallUpdateFieldMap; onChange: (map: CallUpdateFieldMap) => void }) {
  const dupes = duplicateFieldNames(map);
  return (
    <div className="min-w-0 space-y-3">
      <ul className="space-y-3">
        {CALL_UPDATE_FIELDS.map((field: CallUpdateField) => {
          const id = `call-update-field-${field}`;
          return (
            <li key={field} className="grid min-w-0 gap-1.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] sm:items-center sm:gap-4">
              <label htmlFor={id} className="text-sm font-medium">{CALL_UPDATE_FIELD_LABELS[field]}</label>
              <div className="min-w-0 space-y-1">
                <Input id={id} autoComplete="off" spellCheck={false} className="font-mono" placeholder={DEFAULT_CALL_UPDATE_FIELD_MAP[field]} aria-invalid={dupes.has(field) || undefined} aria-describedby={dupes.has(field) ? `${id}-warn` : undefined} value={map[field]} onChange={(event) => onChange(setFieldName(map, field, event.target.value))} />
                {dupes.has(field) ? <p id={`${id}-warn`} className="text-xs text-destructive">Another field reads the same name.</p> : null}
              </div>
            </li>
          );
        })}
      </ul>
      <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" onClick={() => onChange(resetFieldMap())}><RotateCcw className="size-4" aria-hidden />Reset to the standard names</Button>
    </div>
  );
}

// Provider word -> CRM status, matched without regard to case.
export function StatusMappingEditor({ rows, onChange }: { rows: StatusMapping[]; onChange: (rows: StatusMapping[]) => void }) {
  const problems = statusRowProblems(rows);
  return (
    <div className="min-w-0 space-y-3">
      {rows.length === 0 ? <p className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">No words listed. A status that already is a CRM status (such as busy or completed) still works.</p> : null}
      <ul className="space-y-3">
        {rows.map((row, index) => {
          const n = index + 1;
          const problem = problems.get(index);
          return (
            <li key={index} className="grid min-w-0 gap-2 rounded-lg border p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-start sm:border-0 sm:p-0">
              <div className="min-w-0 space-y-1">
                <Input autoComplete="off" spellCheck={false} placeholder="Dialler's word, e.g. NOANSWER" aria-label={`Dialler word, row ${n}`} aria-invalid={problem ? true : undefined} aria-describedby={problem ? `status-word-${index}-warn` : undefined} value={row.provider} onChange={(event) => onChange(setStatusWord(rows, index, event.target.value))} />
                {problem ? <p id={`status-word-${index}-warn`} className="text-xs text-destructive">{problem}</p> : null}
              </div>
              <SelectField id={`status-target-${index}`} label={<span className="sr-only">CRM status, row {n}</span>} value={row.crm} onValueChange={(crm) => { if (isCrmCallStatus(crm)) onChange(setStatusTarget(rows, index, crm)); }}>
                {CRM_CALL_STATUSES.map((status) => <SelectItem key={status} value={status}>{CRM_CALL_STATUS_LABELS[status]}</SelectItem>)}
              </SelectField>
              <Button type="button" variant="ghost" className="min-h-11 sm:size-8 sm:min-h-0 sm:px-0" aria-label={`Remove status, row ${n}`} onClick={() => onChange(removeStatusMapping(rows, index))}>
                <Trash2 className="size-4" aria-hidden /><span className="sm:hidden">Remove</span>
              </Button>
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" onClick={() => onChange(addStatusMapping(rows))}><Plus className="size-4" aria-hidden />Add status</Button>
        <Button type="button" variant="ghost" size="sm" className="min-h-11 sm:min-h-8" onClick={() => onChange(resetStatusMappings())}><RotateCcw className="size-4" aria-hidden />Reset to the standard list</Button>
      </div>
      <p className="text-xs text-muted-foreground">Matched without regard to case. A word not listed keeps the call&apos;s current status.</p>
    </div>
  );
}
