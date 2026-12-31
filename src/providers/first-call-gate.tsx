"use client";

import { lazyWindow, useOpenedOnce } from "@/components/common/lazy-window";
import { isFirstCallOffer } from "@/lib/first-call/offer";
import { useNotifications } from "./notification-provider";

// Like the incoming call's window (inbound-call-popup-gate): downloaded when the first offer comes, and not before.
const OfferWindow = lazyWindow(() => import("@/components/first-call/offer-window").then((loaded) => loaded.FirstCallOfferWindow), { loading: null });

export function FirstCallGate() {
  const { notifications } = useNotifications();
  return useOpenedOnce(notifications.some((item) => isFirstCallOffer(item) && !item.read)) ? <OfferWindow /> : null;
}
