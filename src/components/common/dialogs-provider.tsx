"use client";

import React, { useContext } from "react";
import { useConfirmDialog } from "@/components/common/confirm-dialog";
import { useReasonDialog } from "@/components/common/reason-dialog";
import { DialogsContext } from "@/components/common/dialogs-context";

// App-wide confirm and text-input dialogs, so any component can `await` one without rendering
// its own dialog element -- the replacement for window.confirm / window.prompt (UI/UX plan
// §11.7, Phase 1). Mounted once, in AppProviders; an agency's page has its own.
export function DialogsProvider({ children }: { children: React.ReactNode }) {
    const [confirmDialog, confirm] = useConfirmDialog();
    const [textDialog, askText] = useReasonDialog();
    const value = React.useMemo(() => ({ confirm, askText }), [confirm, askText]);
    return (
        <DialogsContext.Provider value={value}>
            {children}
            {confirmDialog}
            {textDialog}
        </DialogsContext.Provider>
    );
}

function useDialogs() {
    const dialogs = useContext(DialogsContext);
    if (!dialogs) throw new Error("useConfirm/useAskText must be used inside DialogsProvider");
    return dialogs;
}

export function useConfirm() {
    return useDialogs().confirm;
}

export function useAskText() {
    return useDialogs().askText;
}
