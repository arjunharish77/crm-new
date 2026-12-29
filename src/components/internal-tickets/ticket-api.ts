import { apiFetch } from "@/lib/api";
import type { BulkAnswer } from "@/lib/bulk-actions";
import type { MessageDoc } from "@/lib/internal-tickets/message-doc";
import type { AssignChoices, TicketDetail, TicketFile, TicketList, TicketMessages, TicketPerson, TicketSummary, TicketWriting } from "@/lib/internal-tickets/types";

// Every request the ticket screens make, in one place. apiFetch adds /api.

const BASE = "/internal-tickets";
const post = <T = unknown>(path: string, body: unknown = {}, method = "POST") => apiFetch<T>(`${BASE}${path}`, { method, body: JSON.stringify(body) });

export type TicketAction = "take" | "reassign" | "priority" | "wait" | "carryOn" | "resolve" | "confirm" | "reopen" | "cancel" | "decide" | "changeApprovers" | "sendAgain" | "follow" | "unfollow" | "addFollowers" | "removeFollower";
export type SendMessage = { kind: "MESSAGE" | "NOTE"; body: unknown; fileIds: string[]; mentions?: "ADD" | "SKIP"; requestKey: string };
/** What a refusal can carry beside its message (src/lib/server/internal-tickets/errors.ts). */
export type TicketFailure = Error & { status?: number; body?: { fieldErrors?: Record<string, string>; reason?: string; people?: TicketPerson[]; canAdd?: boolean } };

export const ticketApi = {
    list: (params: URLSearchParams | string) => apiFetch<TicketList>(`${BASE}?${params}`),
    summary: () => apiFetch<TicketSummary>(`${BASE}/summary`),
    detail: (id: string) => apiFetch<TicketDetail>(`${BASE}/${id}`),
    messages: (id: string, before?: string) => apiFetch<TicketMessages>(`${BASE}/${id}/messages${before ? `?before=${encodeURIComponent(before)}` : ""}`),
    send: (id: string, message: SendMessage) => post<{ id: string }>(`/${id}/messages`, message),
    edit: (id: string, messageId: string, body: unknown) => post(`/${id}/messages/${messageId}`, { body }, "PATCH"),
    remove: (id: string, messageId: string) => post(`/${id}/messages/${messageId}`, {}, "DELETE"),
    earlier: (id: string, messageId: string) => apiFetch<Array<{ body: MessageDoc; at: string }>>(`${BASE}/${id}/messages/${messageId}`),
    markRead: (id: string) => post(`/${id}/read`),
    writing: (id: string) => apiFetch<TicketWriting>(`${BASE}/${id}/writing`),
    markWriting: (id: string, writing: boolean, note: boolean) => post(`/${id}/writing`, { writing, note }),
    assign: (id: string) => apiFetch<AssignChoices>(`${BASE}/${id}/assign-choices`),
    act: (id: string, action: TicketAction, values: Record<string, unknown> = {}) => post<{ ticket: TicketDetail | null }>(`/${id}/actions`, { action, ...values }),
    /** The same change on many tickets (src/lib/server/internal-tickets/bulk.ts). */
    changeMany: (ids: string[], runKey: string, action: string, values: Record<string, unknown>) => post<BulkAnswer>("/bulk", { ids, runKey, action, ...values }),
    assignMany: () => apiFetch<AssignChoices>(`${BASE}/bulk/assign-choices`),
    followersOfMany: (ids: string[]) => post<TicketPerson[]>("/bulk/followers", { ids }),
    colleagues: (search: string) => apiFetch<TicketPerson[]>(`${BASE}/colleagues${search.trim() ? `?q=${encodeURIComponent(search.trim())}` : ""}`),
    upload: (filename: string, base64: string) => post<TicketFile>("/files", { filename, base64 }),
    removeFile: (id: string) => post(`/files/${id}`, {}, "DELETE"),
};
export const ticketFileUrl = (id: string) => `/api/internal-tickets/files/${id}`;
