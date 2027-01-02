"use client";

import { useCallback, useMemo } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { apiFetch } from "@/lib/api";
import { listErrorMessage } from "@/lib/error-utils";
import { changedHereSince, keptAnswers, keptKey, readUntouched, type Kept } from "@/lib/own-changes";

type Paged<Row> = { data?: Row[]; meta?: { total?: number } } | Row[];
const rowsOf = <Row,>(answer: Paged<Row> | undefined) => (Array.isArray(answer) ? answer : Array.isArray(answer?.data) ? answer.data : []);
const totalOf = <Row,>(answer: Paged<Row> | undefined) => (Array.isArray(answer) ? answer.length : Number(answer?.meta?.total ?? 0));
// Not allowed (any more), or gone: what was kept isn't shown either.
const REFUSED = new Set([401, 403, 404]);

/**
 * The answer to a GET address: the one from last time at once, and the new one as soon as it is there (FE-06). Another
 * address never shows the answer of the one before, and a late answer never overwrites a newer one (FE-16).
 * `path` null: there is nothing to ask yet. `freshMs`: only for the workspace's setup (people, types, statuses): that
 * long it isn't asked again, unless this tab changes the setup.
 */
export function useKeptAnswer<T>(path: string | null, { freshMs }: { freshMs?: number } = {}) {
  const client = keptAnswers();
  const { data, isFetching, isPlaceholderData, error, refetch } = useQuery({
    queryKey: keptKey("answer", path ?? ""),
    queryFn: ({ signal }): Promise<Kept<T>> => readUntouched(() => apiFetch<T>(path!, { signal }), (answer) => rowsOf(answer as Paged<{ id?: string }>)),
    enabled: path !== null,
    staleTime: freshMs ?? 0,
    meta: { setup: freshMs !== undefined },
    // The caller sees with `loading` that these are still the rows of the page before; only their number is used.
    placeholderData: keepPreviousData,
  }, client);
  const refused = REFUSED.has((error as { status?: number } | null)?.status ?? 0);
  const kept = path === null || isPlaceholderData || refused ? undefined : data;
  const change = useCallback((next: (answer: T) => T) => {
    client.setQueryData<Kept<T>>(keptKey("answer", path ?? ""), (now) => now && { ...now, answer: next(now.answer) });
  }, [client, path]);
  const reload = useCallback(async () => { if (path !== null) await refetch(); }, [path, refetch]);
  return {
    answer: kept?.answer,
    askedAt: kept?.askedAt ?? 0,
    /** Of the address before this one, while this one is on its way. */
    before: isPlaceholderData ? data?.answer : undefined,
    /** Nothing to show yet. */
    loading: path === null || (!kept && !(error && !isFetching)),
    /** What is shown is being asked again. */
    refreshing: !!kept && isFetching,
    error: isFetching ? null : (error as (Error & { status?: number }) | null),
    refused: refused && !isFetching,
    reload,
    /** Changes what is shown (and kept) with a save, without asking again. An answer on its way doesn't undo it (readUntouched). */
    change,
  };
}

/** The numbers on a list's tabs. Those shown stay until the new ones are there; null: not known, or they couldn't be loaded. */
export function useKeptNumbers<T>(path: string | null) {
  const { answer, before, error, reload } = useKeptAnswer<T>(path);
  return { numbers: error ? null : answer ?? before ?? null, reload };
}

const NOBODY: never[] = [];
/** A list of the workspace's setup for pick lists and names: people, types, lists of leads. Asked again after five minutes. */
export function useKeptSetup<Row>(path: string | null) {
  const { answer, loading, error, reload } = useKeptAnswer<Row[] | null>(path, { freshMs: 5 * 60_000 });
  return { rows: Array.isArray(answer) ? answer : (NOBODY as Row[]), loaded: !loading, error, reload };
}

/** One page of a list of records, for DataTable. `failed`: what to say when it can't be loaded. */
export function useKeptList<Row extends { id: string }>(path: string | null, failed: string) {
  const { answer, before, askedAt, loading, refreshing, error, refused, reload, change } = useKeptAnswer<Paged<Row>>(path);
  const rows = useMemo(() => rowsOf(answer), [answer]);
  // The rows a change made here touched: not shown as they were, but as waiting, until the new answer is there.
  const isRowWaiting = useMemo(() => (refreshing ? (row: Row) => changedHereSince(row, askedAt) : undefined), [refreshing, askedAt]);
  const setRows = useCallback((next: (rows: Row[]) => Row[]) => {
    change((now) => (Array.isArray(now) ? next(now) : { ...now, data: next(rowsOf(now)) }));
  }, [change]);
  return {
    rows,
    /** While another page loads, the number of the one before keeps its place. */
    total: totalOf(answer ?? before),
    loading,
    error: error ? listErrorMessage(error, failed) : null,
    refused,
    isRowWaiting,
    reload,
    setRows,
  };
}
