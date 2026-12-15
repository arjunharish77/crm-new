"use client";

import { useEffect, useState } from "react";
import { CheckCircle2, MailCheck } from "lucide-react";
import { Button } from "@/components/ui/button";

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
        <main className="mx-auto flex min-h-dvh w-full min-w-0 max-w-md break-words flex-col items-center justify-center p-6 text-center">
            {state === "done" ? (
                <>
                    <CheckCircle2 className="mb-4 size-10 text-primary" aria-hidden />
                    <h1 className="text-lg font-bold">Reply-To address confirmed</h1>
                    <p className="mt-1 w-full min-w-0 break-words text-sm text-muted-foreground">
                        Replies to emails from this workspace can now go to {address ?? "this mailbox"}. You can close this page.
                    </p>
                </>
            ) : state === "missing" ? (
                <p className="text-sm text-muted-foreground">This confirmation link is incomplete. Open the link from the email again.</p>
            ) : (
                <>
                    <MailCheck className="mb-4 size-10 text-muted-foreground" aria-hidden />
                    <h1 className="text-lg font-bold">Confirm your Reply-To address</h1>
                    <p className="mt-1 w-full min-w-0 break-words text-sm text-muted-foreground">
                        A workspace on Unnatify asked to use your mailbox as the Reply-To address for its emails. Confirm only if you expected this.
                    </p>
                    {message ? <p role="alert" className="mt-3 text-sm text-destructive">{message}</p> : null}
                    <Button className="mt-6 h-auto min-h-10 w-full whitespace-normal" disabled={!token || state === "submitting"} onClick={confirm}>
                        {state === "submitting" ? "Confirming..." : "Confirm this address"}
                    </Button>
                </>
            )}
        </main>
    );
}
