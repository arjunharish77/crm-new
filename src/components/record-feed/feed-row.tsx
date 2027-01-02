"use client";

import { useCallback, useState, type ReactNode } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { ChevronDown } from "lucide-react";
import { NamedIcon } from "@/components/common/named-icon";
import { formatWorkspaceDateTime, formatWorkspaceTime } from "@/lib/date-format";
import { formatChangeValue } from "@/lib/display/change-value";
import type { ChangeActor } from "@/lib/change-source";
import type { ChangeEntry, FeedCaptureField, FeedField, FieldChange } from "@/types/record-feed";
import { cn } from "@/lib/utils";

// One compact, expandable line of the Activity or History tab.
// The whole summary is the button; the opened part is a region after it, so links are never
// inside the button. Several rows can be open at once (useOpenSet).

export type FeedRowModel = {
  id: string;
  icon: string | null;
  color?: string | null;
  muted?: boolean; // deleted items
  title: string;
  meta?: string | null;
  excerpt?: string | null;
  // A second compact line under the excerpt (an email's "Latest activity: …" under its subject).
  note?: string | null;
  by: ChangeActor;
  at: string;
  details?: FeedField[];
  links?: Array<{ label: string; href: string | null }>;
  reason?: string | null;
  changes?: FieldChange[];
  history?: ChangeEntry[];
  // P2 WP-L: show the full date with the time (an email moved up by a later event keeps its own time).
  atFull?: boolean;
  // P2 WP-L: extra content in the opened part (an email's nested history and its "Open message" button).
  extra?: ReactNode;
  // A button on the line itself, left of the time (a call's recording). Beside the row's own button, never
  // inside it.
  action?: ReactNode;
};

export function useOpenSet() {
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const toggle = useCallback((id: string) => {
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  return { isOpen: (id: string) => open.has(id), toggle };
}

function Actor({ actor }: { actor: ChangeActor }) {
  return actor.href ? (
    <HoverLink href={actor.href} className="rounded-sm text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{actor.text}</HoverLink>
  ) : (
    <span>{actor.text}</span>
  );
}

function Value({ field }: { field: FeedField }) {
  if (field.actor) {
    return <><Actor actor={field.actor} /> · <time dateTime={String(field.value)}>{formatWorkspaceDateTime(String(field.value))}</time></>;
  }
  const text = formatChangeValue(field.type, field.value);
  if (field.href) {
    return <HoverLink href={field.href} className="rounded-sm text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{text}</HoverLink>;
  }
  return <span className={cn(field.type === "LONG_TEXT" && "whitespace-pre-wrap")}>{text}</span>;
}

// Changes as a table (16 Dec 2026): Field | Old value | New value. Old rows that stored only the new
// value show "Not recorded" as the old one.
export function ChangeList({ changes }: { changes: FieldChange[] }) {
  return (
    <div className="overflow-x-auto rounded-md border">
      <table className="w-full min-w-[28rem] border-collapse text-sm">
        <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
          <tr>
            <th scope="col" className="w-1/4 px-2.5 py-1.5 font-medium">Field</th>
            <th scope="col" className="px-2.5 py-1.5 font-medium">Old value</th>
            <th scope="col" className="px-2.5 py-1.5 font-medium">New value</th>
          </tr>
        </thead>
        <tbody>
          {changes.map((change) => (
            <tr key={change.field} className="border-t align-top">
              <th scope="row" className="px-2.5 py-1.5 text-left font-normal text-muted-foreground">{change.label}</th>
              <td className={cn("px-2.5 py-1.5 break-words text-muted-foreground [overflow-wrap:anywhere]", change.type === "LONG_TEXT" && "whitespace-pre-wrap")}>
                {change.beforeUnknown ? <span className="italic">Not recorded</span> : formatChangeValue(change.type, change.before)}
              </td>
              <td className={cn("px-2.5 py-1.5 break-words [overflow-wrap:anywhere]", change.type === "LONG_TEXT" && "whitespace-pre-wrap")}>{formatChangeValue(change.type, change.after)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// What came along when a lead or opportunity was pushed into the CRM.
export function CapturedValues({ fields }: { fields: FeedCaptureField[] }) {
  return (
    <div className="overflow-x-auto rounded-md border">
      <table className="w-full min-w-[28rem] border-collapse text-sm">
        <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
          <tr>
            <th scope="col" className="w-1/4 px-2.5 py-1.5 font-medium">Field</th>
            <th scope="col" className="px-2.5 py-1.5 font-medium">Value received</th>
            <th scope="col" className="w-1/4 px-2.5 py-1.5 font-medium">What happened</th>
          </tr>
        </thead>
        <tbody>
          {fields.map((field, index) => (
            <tr key={`${index}:${field.label}`} className="border-t align-top">
              <th scope="row" className="px-2.5 py-1.5 text-left font-normal text-muted-foreground">{field.label}</th>
              <td className={cn("px-2.5 py-1.5 break-words [overflow-wrap:anywhere]", field.type === "LONG_TEXT" && "whitespace-pre-wrap")}>{formatChangeValue(field.type, field.value)}</td>
              <td className="px-2.5 py-1.5 text-muted-foreground">{field.outcome}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function FeedRow({ row, open, onToggle }: { row: FeedRowModel; open: boolean; onToggle: () => void }) {
  const panelId = `feed-row-${row.id}`;
  const details = row.details ?? [];
  const time = row.atFull ? formatWorkspaceDateTime(row.at) : formatWorkspaceTime(row.at);
  return (
    <li className={cn("relative", row.muted && "text-muted-foreground")}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={onToggle}
        className="flex min-h-11 w-full items-start gap-3 px-3 py-2.5 text-left hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span aria-hidden className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-muted" style={{ color: row.color || undefined }}>
          <NamedIcon name={row.icon} size={13} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline justify-between gap-3">
            <span className="min-w-0 truncate text-sm">
              <span className="font-medium">{row.title}</span>
              {row.meta ? <span className="text-muted-foreground"> · {row.meta}</span> : null}
            </span>
            {row.action ? <span aria-hidden className="ml-auto w-8 shrink-0 max-md:w-9" /> : null}
            <time dateTime={row.at} title={formatWorkspaceDateTime(row.at)} className="shrink-0 text-xs tabular-nums text-muted-foreground">{time}</time>
          </span>
          {!open && row.excerpt ? <span className="block truncate text-sm">{row.excerpt}</span> : null}
          {!open && row.note ? <span className="block truncate text-sm text-muted-foreground">{row.note}</span> : null}
          <span className="block truncate text-xs text-muted-foreground">{row.by.text}</span>
        </span>
        <ChevronDown aria-hidden size={16} className={cn("mt-1 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none", open && "rotate-180")} />
      </button>
      {row.action ? (
        // Over the space the summary line keeps for it: the same time and arrow, unseen, put it in place.
        <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-end gap-3 px-3 py-2.5">
          <span className="flex h-5 items-center gap-3">
            <span className="pointer-events-auto flex">{row.action}</span>
            <span aria-hidden className="invisible text-xs tabular-nums">{time}</span>
          </span>
          <span aria-hidden className="w-4 shrink-0" />
        </div>
      ) : null}
      {open ? (
        <div id={panelId} role="region" aria-label={`${row.title}, details`} className="space-y-3 border-t px-3 pb-3 pt-2 sm:pl-12">
          {details.length ? (
            <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[max-content_minmax(0,1fr)]">
              {details.map((field, index) => (
                <div key={`${index}:${field.label}`} className="contents">
                  <dt className="text-muted-foreground">{field.label}</dt>
                  <dd className="min-w-0 break-words [overflow-wrap:anywhere] max-sm:mb-1">{<Value field={field} />}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {row.extra ?? null}
          {row.reason ? <p className="text-sm text-muted-foreground">{row.reason}</p> : null}
          {row.changes?.length ? <ChangeList changes={row.changes} /> : null}
          {row.links?.length ? (
            <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
              {row.links.map((link) => <li key={link.href ?? link.label}>{link.href ? <HoverLink href={link.href} className="rounded-sm text-primary underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{link.label}</HoverLink> : <span className="text-muted-foreground">{link.label}</span>}</li>)}
            </ul>
          ) : null}
          {row.history?.length ? (
            <section aria-label="Change history" className="space-y-2">
              <h5 className="text-xs font-medium text-muted-foreground">Change history</h5>
              {row.history.map((entry) => (
                <div key={entry.id} className="space-y-0.5">
                  <p className="text-xs text-muted-foreground"><Actor actor={entry.by} /> · <time dateTime={entry.at}>{formatWorkspaceDateTime(entry.at)}</time></p>
                  {entry.reason ? <p className="text-xs text-muted-foreground">{entry.reason}</p> : null}
                  <ChangeList changes={entry.changes} />
                </div>
              ))}
            </section>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
