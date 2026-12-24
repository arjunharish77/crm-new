"use client";

import { useEffect, useState } from "react";
import { CheckCircle2, Link as LinkIcon, MailCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { BrandLogo } from "@/components/brand/brand-logo";

// Communications P2 WP-G: the owner of an outside mailbox confirms it may be used as a Reply-To
// address. The token is in the URL fragment (never sent to a server log) and is posted only when
// the person presses the button, so a mail scanner opening the link confirms nothing.
export default function ReplyToConfirmPage() {
    const [token, setToken] = useState<string | null>(null);
    const [state, setState] = useState<"ready" | "missing" | "submitting" | "done" | "error">("ready");
    const [message, setMessage] = useState<string | null>(null);
    const [address, setAddress] = useState<string | null>(null);

    useEffect(() => {
        const value = new URLSearchParams(window.location.hash.replace(/^#/, "")).get("token");
        if (value) setToken(value);
        else setState("missing");
        // Remove the token from the address bar and history once read.
        if (value) window.history.replaceState(null, "", window.location.pathname);
    }, []);

    const confirm = async () => {
        if (!token || state === "submitting") return;
        setState("submitting");
        setMessage(null);
        try {
            const response = await fetch("/api/public/communications/reply-to/confirm", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ token }),
            });
            const body = await response.json().catch(() => ({}));
            if (!response.ok) {
                setMessage(typeof body?.message === "string" ? body.message : "This confirmation link isn't valid. Ask for a new one.");
                setState("error");
                return;
            }
            setAddress(typeof body?.address === "string" ? body.address : null);
            setState("done");
        } catch {
            setMessage("The confirmation couldn't be sent. Check your connection and try again.");
            setState("error");
        }
    };

    return (
        <main className="flex min-h-dvh min-w-0 flex-col items-center justify-center gap-6 break-words bg-background p-4 text-foreground">
            <BrandLogo className="h-8" />
            <div className="flex w-full max-w-md min-w-0 flex-col items-center rounded-xl border bg-card p-6 text-center sm:p-8">
            {state === "done" ? (
                <>
                    <CheckCircle2 className="mb-4 size-10 text-primary" aria-hidden />
                    <h1 className="text-lg font-semibold">Reply-To address confirmed</h1>
                    <p className="mt-1 w-full min-w-0 break-words text-sm text-muted-foreground">
                        Replies to emails from this workspace can now go to {address ?? "this mailbox"}. You can close this page.
                    </p>
                </>
            ) : state === "missing" ? (
                <>
                    <LinkIcon className="mb-4 size-10 text-muted-foreground" aria-hidden />
                    <h1 className="text-lg font-semibold">This link is incomplete</h1>
                    <p className="mt-1 text-sm text-muted-foreground">Open the link in the email again. If it still doesn&apos;t work, ask the person who sent it for a new one.</p>
                </>
            ) : (
                <>
                    <MailCheck className="mb-4 size-10 text-muted-foreground" aria-hidden />
                    <h1 className="text-lg font-semibold">Confirm your Reply-To address</h1>
                    <p className="mt-1 w-full min-w-0 break-words text-sm text-muted-foreground">
                        A workspace on Unnatify asked to use your mailbox as the Reply-To address for its emails. Confirm only if you expected this.
                    </p>
                    {message ? <p role="alert" className="mt-3 text-sm text-destructive">{message}</p> : null}
                    <Button className="mt-6 h-auto min-h-10 w-full whitespace-normal" disabled={!token || state === "submitting"} onClick={confirm}>
                        {state === "submitting" ? "Confirming…" : "Confirm this address"}
                    </Button>
                </>
            )}
            </div>
        </main>
    );
}
