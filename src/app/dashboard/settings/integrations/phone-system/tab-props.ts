import type { TelephonyProviderKind } from "@/lib/telephony-config";
import type { IntegrationsSettings } from "../use-integrations-settings";
import type { DraftPatch, TelephonyDraft } from "./telephony-draft";

// What every tab of the phone system screen receives. A tab reads and edits `draft` through
// `onChange`, and reaches anything else (users, teams, do-not-call list, copy helper, handlers)
// on `settings`.
export type PhoneSystemTabProps = {
  draft: TelephonyDraft;
  onChange: DraftPatch;
  providerKind: TelephonyProviderKind;
  // The draft as last loaded or saved, to tell whether there are unsaved edits.
  savedDraft: TelephonyDraft;
  hasUnsavedChanges: boolean;
  tenantId: string | null;
  settings: IntegrationsSettings;
};
