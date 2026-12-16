"use client";

import { createContext, useContext, useRef, useState } from "react";
import { Braces, ChevronDown } from "lucide-react";
import type { TemplateVariable } from "@/lib/communication-templates/variables";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { FieldOption } from "@/components/communications/templates/builder/types";
import { SYSTEM_PLACEHOLDERS, SYSTEM_PLACEHOLDER_LABELS, groupFields, insertAtCaret } from "@/components/communications/templates/builder/variable-insert";

// UI audit TB-20: one searchable "Insert field" menu for the rich-text toolbar, the subject and every
// text input that can hold a variable. It lists the template's variables and the CRM fields the
// author may read (lead, opportunity, owner, workspace and custom fields, from
// /communications/templates/variables). Picking a field declares the variable (key made from the label)
// and inserts {{key}}. The compliance placeholders are offered only where the server allows them
// (the footer line and custom HTML).

export type FieldInsertContextValue = {
  fields: readonly FieldOption[];
  variables: readonly TemplateVariable[];
  /** Declares the variable for this field (or reuses it) and returns its key. */
  declare: (field: FieldOption) => string | null;
};

const FieldInsertContext = createContext<FieldInsertContextValue | null>(null);

export const FieldInsertProvider = FieldInsertContext.Provider;

export function useFieldInsert() {
  return useContext(FieldInsertContext);
}

export function InsertFieldMenu({
  onInsert,
  allowSystem = false,
  label = "Insert field",
  compact = false,
  disabled = false,
}: {
  /** Receives the token to insert, such as {{lead_name}}. */
  onInsert: (token: string) => void;
  allowSystem?: boolean;
  label?: string;
  compact?: boolean;
  disabled?: boolean;
}) {
  const context = useFieldInsert();
  const [open, setOpen] = useState(false);
  const variables = context?.variables ?? [];
  const fields = context?.fields ?? [];
  const declaredFieldIds = new Set(variables.map((variable) => `${variable.source}:${variable.fieldId}`));
  const groups = groupFields(fields.filter((field) => !declaredFieldIds.has(`${field.source}:${field.fieldId}`)));
  const pick = (token: string) => {
    setOpen(false);
    onInsert(token);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size={compact ? "icon-xs" : "xs"}
          disabled={disabled}
          aria-label={compact ? label : undefined}
          title={compact ? label : undefined}
          onMouseDown={(event) => event.preventDefault()}
        >
          <Braces />
          {compact ? null : <>{label}<ChevronDown className="opacity-60" /></>}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-72 p-0" align="start">
        <Command>
          <CommandInput placeholder="Search fields…" aria-label="Search fields" />
          <CommandList className="max-h-72">
            <CommandEmpty>No field matches.</CommandEmpty>
            {variables.length ? (
              <CommandGroup heading="Already in this template">
                {variables.map((variable) => (
                  <CommandItem key={`v-${variable.key}`} value={`${variable.label ?? ""} ${variable.key}`} onSelect={() => pick(`{{${variable.key}}}`)}>
                    <span className="min-w-0 flex-1 truncate">{variable.label ?? fields.find((field) => field.source === variable.source && field.fieldId === variable.fieldId)?.label ?? variable.key}</span>
                    <span className="font-mono text-xs text-muted-foreground">{`{{${variable.key}}}`}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            ) : null}
            {context
              ? groups.map((group) => (
                  <CommandGroup key={group.heading} heading={group.heading}>
                    {group.fields.map((field) => (
                      <CommandItem
                        key={`${field.source}:${field.fieldId}`}
                        value={`${group.heading} ${field.label} ${field.fieldId}`}
                        onSelect={() => {
                          const key = context.declare(field);
                          if (key) pick(`{{${key}}}`);
                        }}
                      >
                        {field.label}
                      </CommandItem>
                    ))}
                  </CommandGroup>
                ))
              : null}
            {allowSystem ? (
              <CommandGroup heading="Unsubscribe and address">
                {SYSTEM_PLACEHOLDERS.map((key) => (
                  <CommandItem key={key} value={`${SYSTEM_PLACEHOLDER_LABELS[key]} ${key}`} onSelect={() => pick(`{{${key}}}`)}>
                    {SYSTEM_PLACEHOLDER_LABELS[key]}
                  </CommandItem>
                ))}
              </CommandGroup>
            ) : null}
          </CommandList>
        </Command>
        <p className="border-t px-3 py-2 text-xs text-muted-foreground">Picking a field adds it to Variables, where you can set a default.</p>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Caret-aware insertion for a plain <input> or <textarea>: `insert(token)` puts the token where the
 * caret was (inputs keep their selection after losing focus to the menu), then restores the caret.
 */
export function useCaretInsert<T extends HTMLInputElement | HTMLTextAreaElement>(value: string, onChange: (value: string) => void, pad = true) {
  const ref = useRef<T | null>(null);
  const insert = (token: string) => {
    const element = ref.current;
    const result = insertAtCaret(value, token, element?.selectionStart, element?.selectionEnd, pad);
    onChange(result.value);
    requestAnimationFrame(() => {
      const current = ref.current;
      if (!current) return;
      current.focus();
      current.setSelectionRange(result.caret, result.caret);
    });
  };
  return { ref, insert };
}
