"use client";

import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { EmailComposerDialog, type SentEmail } from "@/components/communications/composer/email-composer-dialog";
import { SendEmailButton } from "@/components/communications/composer/send-email-button";
import { useEmailComposer } from "@/components/communications/composer/use-email-composer";
import { answerBlockedReason, answerKept, answerSubject } from "@/lib/case-email-answer";

// "Email this answer" on a case (27 Dec 2026): the lead page's own email window, opened with the comment
// that was typed. The email goes to the case's lead, with all the checks of an email from the lead page
// (Do not Email, the sender, approval, the person's rights); what was sent is then kept on the case.
export function CaseEmailAnswer({ record, text, onSent }: {
  record: { id: string; caseNumber: number; subject: string; openLeadId: string; requesterEmail?: string | null; requesterName?: string | null };
  text: string;
  onSent: () => void;
}) {
  const composer = useEmailComposer("LEAD", record.openLeadId);
  const keep = async ({ outcome, text: sent }: SentEmail) => {
    const comment = answerKept(outcome, sent);
    if (!comment) return;
    try {
      await apiFetch(`/cases/${record.id}/comments`, { method: "POST", body: JSON.stringify(comment) });
    } catch {
      toast.warning("The email was accepted, but it couldn't be saved on the case. Your text is still in the comment box: save it from there.");
      return;
    }
    onSent();
  };
  return (
    <>
      <SendEmailButton main label="Email this answer" blockedReason={composer.blockedReason ?? answerBlockedReason(composer.context?.recipient, record.requesterEmail)} loading={composer.loading} onOpen={composer.openComposer} />
      <EmailComposerDialog composer={composer} recordLabel={record.requesterName || "the lead"} start={{ subject: answerSubject(record), text }} onSent={keep} />
    </>
  );
}
