"use client";

import { useEffect, useState } from "react";
import { Loader2, Mail } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate, formatWorkspaceDateTime, formatWorkspaceTime } from "@/lib/date-format";
import type { FeedMessage, FeedMessageEvent } from "@/types/record-feed";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";

// Communications P2 WP-L (spec §10, T09/T10): a client-domain email on the Activity tab.
//   - latestActivityText: "Latest activity: Delivered at 12:30 AM" (with the date when not today).
//   - MessageEventList: the nested history, shown when the card is opened (no modal needed).
//   - MessageHistoryDialog: the modal with three tabs. The content tab shows the SENT snapshot in an
//     <iframe sandbox=""> (no scripts, forms, popups or top navigation; opaque origin) from an inert
//     srcdoc the server built (no remote loads, links removed); unsubscribe links are hidden; BCC only
//     for admins; expired or failed content shows an explicit "unavailable" state, never a re-render.

export function latestActivityText(latest: FeedMessage["latest"], now = new Date()): string | null {
  if (!latest) return null;
  const sameDay = formatWorkspaceDate(latest.at) === formatWorkspaceDate(now);
  const when = sameDay ? formatWorkspaceTime(latest.at) : `${formatWorkspaceDate(latest.at)}, ${formatWorkspaceTime(latest.at)}`;
  return `Latest activity: ${latest.label} at ${when}`;
}

export function MessageEventList({ events }: { events: FeedMessageEvent[] }) {
  if (!events.length) return <p className="text-sm text-muted-foreground">No history yet.</p>;
  return (
    <ol className="space-y-1 text-sm">
      {events.map((event) => (
        <li key={event.id} className="flex flex-wrap items-baseline gap-x-2">
          <time dateTime={event.at} className="shrink-0 text-xs tabular-nums text-muted-foreground">{formatWorkspaceDateTime(event.at)}</time>
          <span>{event.label}{event.simulator ? <span className="text-muted-foreground"> (test address)</span> : null}</span>
          {event.reason ? <span className="text-muted-foreground">· {event.reason}</span> : null}
        </li>
      ))}
    </ol>
  );
}

export function MessageTimelinePanel({ message, onOpen }: { message: FeedMessage; onOpen: () => void }) {
  return (
    <section aria-label="Message history" className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h5 className="text-xs font-medium text-muted-foreground">Message history</h5>
        <Button type="button" variant="outline" size="sm" onClick={onOpen}><Mail size={14} aria-hidden /> Open message</Button>
      </div>
      <MessageEventList events={message.events} />
    </section>
  );
}

type HistoryContent =
  | { available: true; subject: string; from: string; to: string[]; cc: string[]; bcc: string[]; replyTo: string[]; previewDocument: string | null; text: string | null }
  | { available: false; reason: "FIELD_HIDDEN" | "EXPIRED" | "PENDING" | "MISSING" | "INTEGRITY_FAILED" | "DECRYPT_FAILED" };

export type MessageHistoryResponse = {
  message: { ref: string; status: string; outcome: string; createdAt: string; acceptedAt: string | null; latest: FeedMessage["latest"]; sentBy: string | null };
  events: FeedMessageEvent[];
  content: HistoryContent;
  technical: Record<string, string | number | boolean | null> | null;
};

export const UNAVAILABLE_TEXT: Record<Extract<HistoryContent, { available: false }>["reason"], string> = {
  FIELD_HIDDEN: "The text is left out: it may show a field that is hidden from you.",
  EXPIRED: "The sent copy of this email is no longer kept (copies are kept for 2 years).",
  PENDING: "The sent copy of this email isn't stored yet.",
  MISSING: "There is no sent copy of this email.",
  INTEGRITY_FAILED: "The sent copy of this email failed its integrity check, so it isn't shown.",
  DECRYPT_FAILED: "The sent copy of this email couldn't be opened, so it isn't shown.",
};

function Row({ label, value }: { label: string; value: string | null | undefined }) {
  if (!value) return null;
  return (
    <div className="contents">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words [overflow-wrap:anywhere]">{value}</dd>
    </div>
  );
}

export function MessageHistoryDialog({ messageRef, open, onOpenChange }: { messageRef: string | null; open: boolean; onOpenChange: (open: boolean) => void }) {
  const [data, setData] = useState<MessageHistoryResponse | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!open || !messageRef) return;
    const controller = new AbortController();
    setData(null);
    setFailed(false);
    apiFetch<MessageHistoryResponse>(`/communications/messages/${encodeURIComponent(messageRef)}/history`, { signal: controller.signal })
      .then((response) => { if (!controller.signal.aborted) setData(response); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [open, messageRef]);

  const content = data?.content;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{content?.available ? content.subject || "(no subject)" : "Email"}</DialogTitle>
          <DialogDescription>{data ? `Queued ${formatWorkspaceDateTime(data.message.createdAt)}${data.message.latest ? ` · ${latestActivityText(data.message.latest)}` : ""}` : "The email as it was sent, and what happened to it."}</DialogDescription>
        </DialogHeader>
        {failed ? (
          <p className="text-sm text-muted-foreground">This email couldn&apos;t be loaded. It may have been removed, or you may not have access to it.</p>
        ) : !data ? (
          <div className="flex justify-center py-6"><Loader2 className="size-6 animate-spin text-muted-foreground" aria-label="Loading" /></div>
        ) : (
          <Tabs defaultValue="content" className="min-w-0">
            <TabsList>
              <TabsTrigger value="content">Message</TabsTrigger>
              <TabsTrigger value="events">History</TabsTrigger>
              {data.technical ? <TabsTrigger value="technical">Technical details</TabsTrigger> : null}
            </TabsList>
            <TabsContent value="content" className="space-y-3">
              {content && content.available ? (
                <>
                  <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[max-content_minmax(0,1fr)]">
                    <Row label="From" value={content.from} />
                    <Row label="To" value={content.to.join(", ")} />
                    <Row label="Cc" value={content.cc.join(", ")} />
                    <Row label="Bcc" value={content.bcc.join(", ")} />
                    <Row label="Reply-To" value={content.replyTo.join(", ")} />
                    <Row label="Accepted for delivery" value={data.message.acceptedAt ? formatWorkspaceDateTime(data.message.acceptedAt) : null} />
                  </dl>
                  {content.previewDocument ? (
                    // Empty sandbox: no scripts, forms, popups, top navigation or same-origin access.
                    <iframe
                      title="Sent email"
                      sandbox=""
                      srcDoc={content.previewDocument}
                      referrerPolicy="no-referrer"
                      loading="lazy"
                      className="h-[50vh] w-full rounded-md border bg-white"
                    />
                  ) : content.text ? (
                    <pre className="max-h-[50vh] overflow-auto whitespace-pre-wrap rounded-md border p-3 text-sm">{content.text}</pre>
                  ) : (
                    <p className="text-sm text-muted-foreground">This email has no body.</p>
                  )}
                  <p className="text-xs text-muted-foreground">Shown exactly as sent. Images from the web and links are turned off in this preview, and unsubscribe links are hidden.</p>
                </>
              ) : content ? (
                <p role="status" className={cn("rounded-md border border-dashed p-4 text-sm text-muted-foreground")}>{UNAVAILABLE_TEXT[content.reason]}</p>
              ) : null}
            </TabsContent>
            <TabsContent value="events"><MessageEventList events={data.events} /></TabsContent>
            {data.technical ? (
              <TabsContent value="technical">
                <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[max-content_minmax(0,1fr)]">
                  {Object.entries(data.technical).map(([key, value]) => <Row key={key} label={key} value={value === null ? null : String(value)} />)}
                </dl>
              </TabsContent>
            ) : null}
          </Tabs>
        )}
      </DialogContent>
    </Dialog>
  );
}
