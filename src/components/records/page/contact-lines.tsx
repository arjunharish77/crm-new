import { Mail, Phone } from "lucide-react";
import { PhoneText } from "@/components/common/phone-text";
import { Button } from "@/components/ui/button";

/** Whom the page is about, and how to reach them. A lead has its own; an opportunity has its own name, phone and email. */
export type RecordContact = {
    /** What the page calls them: the person's name, or the record's. */
    name: string;
    /** The person's own name, when there is one. */
    person?: string | null;
    email?: string | null;
    /** In place of the address when there is none. */
    noEmail: string;
    phone?: string | null;
    phoneHidden?: boolean;
    phoneReviewReason?: string | null;
    /** Who confirms a number that needs review. */
    reviewHint: string;
};

export const hasPhone = (contact: RecordContact) => !contact.phoneReviewReason && (!!contact.phone || !!contact.phoneHidden);

const PRESS = "min-w-0 rounded-sm text-left hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** The email address opens the composer, the number calls. */
export function ContactLines({ contact, canCall, onCall, onEmail }: { contact: RecordContact; canCall: boolean; onCall: () => void; onEmail: () => void }) {
    const hidden = <span className="text-muted-foreground">Hidden</span>;
    return (
        <ul className="space-y-2 text-sm">
            <li className="flex min-w-0 items-center gap-2">
                <Mail className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                {contact.email ? <button type="button" onClick={onEmail} className={`${PRESS} break-all`}>{contact.email}</button> : <span className="text-muted-foreground">{contact.noEmail}</span>}
            </li>
            {/* With large text the Call button goes under the number, and a number wider than the card wraps. */}
            <li className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <span className="flex min-w-0 max-w-full items-center gap-2">
                    <Phone className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    {contact.phoneReviewReason ? <span role="status" className="min-w-0 text-sm text-status-warning-foreground">{contact.phone} — Needs review. {contact.reviewHint}</span> : hasPhone(contact) ? (
                        canCall ? (
                            <button type="button" onClick={onCall} aria-label={`Call ${contact.name}`} className={`${PRESS} tabular-nums`}>
                                {contact.phone ? <PhoneText value={contact.phone} wraps /> : hidden}
                            </button>
                        ) : contact.phone ? <span className="min-w-0 tabular-nums"><PhoneText value={contact.phone} wraps /></span> : hidden
                    ) : <span className="text-muted-foreground">No phone</span>}
                </span>
                {canCall ? <Button size="xs" variant="outline" className="ml-auto" onClick={onCall}>Call</Button> : null}
            </li>
        </ul>
    );
}
