// Client-safe pieces of the inbound-call popup.
export type InboundPopupOptions = { hideClose: boolean; externalUrl: string | null; providerName: string };

export const DEFAULT_POPUP_OPTIONS: InboundPopupOptions = { hideClose: false, externalUrl: null, providerName: "your phone system" };

export function readPopupOptions(raw: unknown): InboundPopupOptions {
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const externalUrl = typeof value.externalUrl === "string" && value.externalUrl.startsWith("https://") ? value.externalUrl : null;
  return {
    hideClose: value.hideClose === true,
    externalUrl,
    providerName: typeof value.providerName === "string" && value.providerName.trim() ? value.providerName.trim().slice(0, 60) : DEFAULT_POPUP_OPTIONS.providerName,
  };
}

// With no close button the popup has to go away by itself once the call is over.
export function shouldAutoDismiss(popup: Pick<InboundPopupOptions, "hideClose">, callView: { terminal?: boolean } | null | undefined): boolean {
  return popup.hideClose && callView?.terminal === true;
}
