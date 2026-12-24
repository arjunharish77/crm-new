"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { fetchCached } from "@/lib/views-metadata-cache";

export type TeamOption = { id: string; name: string };

/** The workspace's teams for a team filter; asked for only when `enabled`. */
export function useTeams(enabled: boolean): TeamOption[] {
    const [teams, setTeams] = useState<TeamOption[]>([]);
    useEffect(() => {
        if (!enabled) return;
        let active = true;
        fetchCached("team-options", () => apiFetch<any[]>("/teams"))
            .then((rows) => { if (active) setTeams((Array.isArray(rows) ? rows : []).map((team) => ({ id: String(team.id), name: String(team.name ?? "Unnamed team") }))); })
            .catch(() => undefined);
        return () => { active = false; };
    }, [enabled]);
    return teams;
}
