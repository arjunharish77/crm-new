import { useState } from "react";
import { apiFetch } from "@/lib/api";
import { handOver, type HandedAnswers } from "@/lib/handed-answers";
import { recordPagePaths, recordPageSetupPaths, recordPath, type RecordPageType } from "@/lib/record-page-paths";
import { readSharedList, sharedListKey } from "@/lib/shared-list-store";

// A record's page asks for everything it shows in one request, while it is drawn for the first time; its parts then
// find their answer waiting and ask for themselves only when they refresh (FE-01, audit of January 2027).

const isKept = (path: string) => { const key = sharedListKey(path); return !!key && !!readSharedList(key); };

let last: { key: string; at: number } | null = null;

function openRecord(type: RecordPageType, id: string): null {
  if (typeof window === "undefined" || !id) return null;
  // React draws twice in development: one request.
  const key = `${type}:${id}`;
  if (last?.key === key && Date.now() - last.at < 1_000) return null;
  last = { key, at: Date.now() };
  // Statuses, fields and the like, unless another page just asked for them.
  const setup = Object.values(recordPageSetupPaths(type));
  const withSetup = setup.some((path) => !isKept(path));
  const paths = [...Object.values(recordPagePaths(type, id)), ...(withSetup ? setup.filter((path) => !isKept(path)) : [])];
  handOver(paths, apiFetch<HandedAnswers>(`${recordPath(type, id)}/page${withSetup ? "?setup=1" : ""}`));
  return null;
}

/** Call it first thing in the page, which is drawn anew for every record (a `key`). */
export function useOpenRecord(type: RecordPageType, id: string) {
  useState(() => openRecord(type, id));
}
