import { createContext } from "react";
import type { ConfirmRequest } from "@/components/common/confirm-dialog";
import type { ReasonRequest } from "@/components/common/reason-dialog";

export type Dialogs = {
    confirm: (request: ConfirmRequest) => Promise<boolean>;
    askText: (request: ReasonRequest) => Promise<string | null>;
};

// Its own file, so the dialogs themselves can ask before closing without importing the provider.
export const DialogsContext = createContext<Dialogs | null>(null);
