"use client";

import { useNotifications } from "./notification-provider";
import { lazyWindow, useOpenedOnce } from "@/components/common/lazy-window";

// The incoming-call window (inbound-call-popup-provider) brings the Create lead, Add activity and Add
// task windows with it: about two thirds of the script the root layout used to put on every page,
// sign-in and public forms included. It is driven only by INBOUND_CALL notifications, so it is
// downloaded when the first one arrives and stays mounted from then on. It reads the same notification
// list it always did, so the call that triggered the download is the first one it shows.
const InboundCallPopup = lazyWindow(() => import("./inbound-call-popup-provider").then((loaded) => loaded.InboundCallPopupProvider), { loading: null });

export function InboundCallPopupGate({ children }: { children: React.ReactNode }) {
    const { notifications } = useNotifications();
    const needed = useOpenedOnce(notifications.some((item) => item.data?.type === "INBOUND_CALL"));
    return (
        <>
            {children}
            {needed ? <InboundCallPopup>{null}</InboundCallPopup> : null}
        </>
    );
}
