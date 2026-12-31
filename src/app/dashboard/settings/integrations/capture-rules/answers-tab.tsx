"use client";

import { Section } from "@/components/common/section";
import { Card } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ANSWER_LABELS, ANSWERS, type CaptureAnswer, type CaptureSettings } from "@/lib/capture/settings";
import type { CaptureSettingsPage } from "@/lib/server/capture/settings";

const AS_WORKSPACE = "WORKSPACE";

/** What a sender is told about a lead or opportunity that was there, and whether the lead's owner hears of it. */
export function AnswersTab({ connections, settings, onChange, disabled }: {
    connections: CaptureSettingsPage["connections"]; settings: CaptureSettings; onChange: (settings: CaptureSettings) => void; disabled?: boolean;
}) {
    const setOwn = (id: string, value: string) => {
        const { [id]: _, ...rest } = settings.answers;
        onChange({ ...settings, answers: value === AS_WORKSPACE ? rest : { ...rest, [id]: value as CaptureAnswer } });
    };
    const choices = ANSWERS.map((value) => <SelectItem key={value} value={value}>{ANSWER_LABELS[value]}</SelectItem>);
    return (
        <div className="space-y-4">
            <Card className="max-w-5xl gap-0 px-4 py-1">
                <Section layout="split" title="Answer to the sender" description="When the lead or opportunity was there already. A new one is always answered as created.">
                    <Select value={settings.answer} disabled={disabled} onValueChange={(value) => onChange({ ...settings, answer: value as CaptureAnswer })}>
                        <SelectTrigger className="w-80 max-w-full" aria-label="Answer to the sender"><SelectValue /></SelectTrigger>
                        <SelectContent>{choices}</SelectContent>
                    </Select>
                    <p className="text-xs text-muted-foreground">This changes only the answer. The record is updated by the rules in every case.</p>
                </Section>
                <Section layout="split" title="Alert" description="So that a person who asks again gets a call.">
                    <div className="flex items-center gap-3">
                        <Switch id="capture-tell-owner" checked={settings.tellOwner} disabled={disabled} onCheckedChange={(tellOwner) => onChange({ ...settings, tellOwner })} />
                        <Label htmlFor="capture-tell-owner">Tell the lead&apos;s owner when the person comes in again</Label>
                    </div>
                </Section>
            </Card>
            <Card className="max-w-3xl gap-0 overflow-hidden py-0">
                <Table>
                    <TableHeader><TableRow><TableHead>Sender</TableHead><TableHead className="max-md:hidden">Kind</TableHead><TableHead className="w-80 max-md:w-52">Answer</TableHead></TableRow></TableHeader>
                    <TableBody>
                        {connections.map((item) => (
                            <TableRow key={item.id}>
                                <TableCell className="max-w-0 truncate font-medium" title={item.name}>{item.name}</TableCell>
                                <TableCell className="max-md:hidden">{item.kind}</TableCell>
                                <TableCell>
                                    <Select value={settings.answers[item.id] ?? AS_WORKSPACE} disabled={disabled} onValueChange={(value) => setOwn(item.id, value)}>
                                        <SelectTrigger className="w-full" aria-label={`Answer to ${item.name}`}><SelectValue /></SelectTrigger>
                                        <SelectContent><SelectItem value={AS_WORKSPACE}>As above</SelectItem>{choices}</SelectContent>
                                    </Select>
                                </TableCell>
                            </TableRow>
                        ))}
                    </TableBody>
                </Table>
            </Card>
        </div>
    );
}
