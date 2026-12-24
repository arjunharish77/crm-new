"use client";

import { useCallback } from "react";
import { useRouter } from "next/navigation";
import { cameFromApp } from "@/lib/app-navigation";

// The Back arrow on a record: the page the person came from, or the record's list when the record was
// opened directly (a new tab, a link in an email), where the browser's Back leaves the CRM.
export function useBackToList(listHref: string) {
    const router = useRouter();
    return useCallback(() => {
        if (cameFromApp()) router.back();
        else router.push(listHref);
    }, [router, listHref]);
}
