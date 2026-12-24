"use client";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectItem } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import type { UserAgentMapping } from "@/lib/telephony-config";

type MappingUser = { id: string; name: string; email: string };

// One row per rep. From the md breakpoint it is a table; below that each row is a bordered card
// with its three labelled fields, because this is an editor and should not scroll sideways.
// Each control's name is "<field>, row N": the visible caption only repeats it on narrow screens.
export function AgentMappingTable({ rows, users, onChange, showAgentId }: {
  rows: UserAgentMapping[];
  users: MappingUser[];
  onChange: (rows: UserAgentMapping[]) => void;
  showAgentId: boolean;
}) {
  const update = (index: number, patch: Partial<UserAgentMapping>) => onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  const unknownIds = rows.map((row) => row.userId).filter((id) => id && !users.some((user) => user.id === id));
  const gridCols = showAgentId ? "md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1fr)_auto]" : "md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_auto]";
  return (
    <div className="min-w-0 space-y-3">
      {rows.length === 0 ? (
        <p className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">No agents added. Calls ring the phone on the user&apos;s CRM profile, or the default agent phone.</p>
      ) : (
        <Table exportName="Phone system agents" className="block md:table">
          <TableHeader className="hidden md:table-header-group">
            <TableRow>
              <TableHead>User</TableHead>
              <TableHead>Agent phone</TableHead>
              {showAgentId ? <TableHead>Agent id or extension</TableHead> : null}
              <TableHead className="w-10"><span className="sr-only">Remove</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody className="block space-y-3 md:table-row-group md:space-y-0">
            {rows.map((row, index) => {
              const n = index + 1;
              const takenElsewhere = new Set(rows.filter((_, i) => i !== index).map((other) => other.userId).filter(Boolean));
              return (
                <TableRow key={index} className={`grid gap-3 rounded-lg border p-3 md:table-row md:rounded-none md:border-0 md:border-b md:p-0 ${gridCols}`}>
                  <TableCell className="block min-w-0 p-0 md:table-cell md:p-2 md:align-top">
                    <SelectField
                      id={`agent-user-${index}`}
                      label={<><span className="md:sr-only">User</span><span className="sr-only">, row {n}</span></>}
                      value={row.userId || undefined}
                      onValueChange={(userId) => update(index, { userId })}
                      placeholder="Choose a user"
                    >
                      {users.map((user) => (
                        <SelectItem key={user.id} value={user.id} disabled={takenElsewhere.has(user.id)}>{user.name || user.email}{user.name && user.email ? ` (${user.email})` : ""}</SelectItem>
                      ))}
                      {unknownIds.filter((id) => id === row.userId).map((id) => <SelectItem key={id} value={id}>Unknown user</SelectItem>)}
                    </SelectField>
                  </TableCell>
                  <TableCell className="block min-w-0 p-0 md:table-cell md:p-2 md:align-top">
                    <span aria-hidden className="mb-1.5 block text-sm font-medium md:hidden">Agent phone</span>
                    <Input type="tel" inputMode="tel" autoComplete="off" placeholder="+919876543210" aria-label={`Agent phone, row ${n}`} value={row.phoneNumber} onChange={(event) => update(index, { phoneNumber: event.target.value })} />
                  </TableCell>
                  {showAgentId ? (
                    <TableCell className="block min-w-0 p-0 md:table-cell md:p-2 md:align-top">
                      <span aria-hidden className="mb-1.5 block text-sm font-medium md:hidden">Agent id or extension</span>
                      <Input autoComplete="off" aria-label={`Agent id or extension, row ${n}`} value={row.agentId} onChange={(event) => update(index, { agentId: event.target.value })} />
                    </TableCell>
                  ) : null}
                  <TableCell className="block p-0 md:table-cell md:p-2 md:align-top">
                    <Button type="button" variant="ghost" size="sm" className="md:size-9 md:px-0" aria-label={`Remove row ${n}`} onClick={() => onChange(rows.filter((_, i) => i !== index))}>
                      <Trash2 className="size-4" aria-hidden />
                      <span className="md:hidden">Remove</span>
                    </Button>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" variant="outline" size="sm" onClick={() => onChange([...rows, { userId: "", phoneNumber: "", agentId: "" }])}>
          <Plus className="size-4" aria-hidden />
          Add agent
        </Button>
        <p className="text-xs text-muted-foreground">Saved with country code, e.g. +919876543210</p>
      </div>
    </div>
  );
}
