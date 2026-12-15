import { StatusBadge } from "@/components/common/status-badge";
import { domainStateText, RECORD_STATUS_TEXT, type RecordStatus } from "@/lib/communication-domains/records";

// Status pills for the Email domains pages (sentence case, status tones; UI/UX plan decision 25).
export function DomainStatusBadge({ state }: { state: string }) {
    const text = domainStateText(state);
    return <StatusBadge tone={text.tone} label={text.label} />;
}

export function RecordStatusBadge({ status }: { status: RecordStatus }) {
    const text = RECORD_STATUS_TEXT[status];
    return <StatusBadge tone={text.tone} label={text.label} />;
}
