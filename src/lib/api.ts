import { isPublicPagePath, loginPathFromHere } from './safe-return-path';
import { toast } from "sonner";

import { getUserFriendlyError } from './error-utils';
import { KEY_REFUSED, pressOf, pressOnce, STILL_WORKING } from './press-key';
import { startOwnChange } from './own-changes';
import { dropHanded, takeHanded } from './handed-answers';

const API_URL = '/api';
const API_DEBUG = process.env.NEXT_PUBLIC_API_DEBUG === 'true';

function debugLog(method: 'log' | 'warn' | 'error', ...args: unknown[]) {
    if (API_DEBUG) console[method](...args);
}

function createNetworkError(endpoint: string) {
    const error: any = new Error('Could not reach the app server. Please refresh once the server is ready.');
    error.status = 0;
    error.originalMessage = `Network request failed for ${endpoint}`;
    return error;
}

// Several parts of one page often ask for the same thing at the same moment (the lead, the unread
// count, the email composer's options). Plain GETs that start within a second of each other share one
// request; each caller still gets its own copy of the answer. Any change sent to the server ends the
// sharing, so a reload after a save never gets an answer from before it.
const SHARE_WINDOW_MS = 1000;
const inFlight = new Map<string, { startedAt: number; answer: Promise<unknown> }>();

export async function apiFetch<T = any>(endpoint: string, options: RequestInit = {}): Promise<T> {
    if (typeof window === 'undefined') return requestApi<T>(endpoint, options);
    const isGet = (options.method ?? 'GET').toUpperCase() === 'GET';
    if (!isGet) {
        inFlight.clear();
        dropHanded();
        const over = startOwnChange(endpoint, options.body);
        // What creates or sends something carries a key, so that a second press does it once (press-key.ts).
        const press = pressOf(endpoint, options);
        try {
            return await (press ? pressOnce(press, (key, body) => requestApi<T>(endpoint, { ...options, body }, key)) : requestApi<T>(endpoint, options));
        } finally {
            inFlight.clear();
            dropHanded();
            over();
        }
    }
    // A caller that can cancel, or that sends its own headers, gets its own request.
    const extra = Object.keys(options).filter((key) => key !== 'method');
    if (extra.length) return requestApi<T>(endpoint, options, undefined, extra.every((key) => key === 'signal') ? takeHanded(endpoint) : null);
    const shared = inFlight.get(endpoint);
    if (shared && Date.now() - shared.startedAt < SHARE_WINDOW_MS) return structuredClone(await shared.answer) as T;
    const entry = { startedAt: Date.now(), answer: requestApi<T>(endpoint, options, undefined, takeHanded(endpoint)) as Promise<unknown> };
    inFlight.set(endpoint, entry);
    try {
        return await entry.answer as T;
    } finally {
        if (inFlight.get(endpoint) === entry) inFlight.delete(endpoint);
    }
}

// FE-02 (January 2027 audit): one page is up to 26 reads, so a busy minute can reach the request limit just before it
// ends. A read that is refused waits for the server's Retry-After and is sent once more; the small spread keeps a
// page's reads from all coming back together. A longer wait than this isn't worth it: the message is shown at once.
const LONGEST_RETRY_AFTER_SECONDS = 5;
const RETRY_SPREAD_MS = 1000;

function retryDelayMs(response: Response): number | null {
    const header = response.headers.get('retry-after');
    if (response.status !== 429 || !header?.trim()) return null;
    const seconds = Number(header);
    if (!(seconds >= 0 && seconds <= LONGEST_RETRY_AFTER_SECONDS)) return null;
    return seconds * 1000 + Math.floor(Math.random() * RETRY_SPREAD_MS);
}

function pause(ms: number, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        const stop = () => {
            clearTimeout(timer);
            reject(new DOMException('The operation was aborted', 'AbortError'));
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', stop);
            resolve();
        }, ms);
        if (signal.aborted) stop();
        else signal.addEventListener('abort', stop, { once: true });
    });
}

// How often a press asks again while the server is still busy with the one before it, within the 30 seconds.
const STILL_WORKING_MS = 1500;
const isStillWorking = async (response: Response) => response.status === 409 && (await response.clone().json().catch(() => null))?.errorCode === STILL_WORKING;

/** `handed`: the answer may have come with another request already (handed-answers.ts). */
async function requestApi<T>(endpoint: string, options: RequestInit, pressKey?: string, handed?: Promise<Response | null> | null): Promise<T> {
    const requestId = Math.random().toString(36).substring(7);
    const startTime = Date.now();
    // Gap checklist Module 10's "performance UX polish" item, "request cancellation on
    // tab/filter changes" -- previously `options.signal` was silently clobbered below (spread
    // before the internal timeout controller's own `signal`), so a caller had NO way to cancel
    // an in-flight request at all. `timedOut` distinguishes OUR OWN 30s timeout abort from the
    // caller's own cancellation in the catch block below, so a deliberate cancellation (e.g. the
    // user changed filters) never surfaces as a misleading "Request timed out" error.
    const externalSignal = options.signal;
    let timedOut = false;

    debugLog('log', `[API ${requestId}] Starting fetch to: ${endpoint}`, {
        method: options.method || 'GET',
        timestamp: new Date().toISOString()
    });

    // F06 fix (WP05): session auth is now an HttpOnly cookie -- there is no token for this code
    // to read anymore, and none is needed: the browser attaches the cookie automatically to
    // this same-origin request, exactly like it already does for a plain <form> submission.
    const headers = {
        'Content-Type': 'application/json',
        ...options.headers,
        ...(pressKey ? { 'Idempotency-Key': pressKey } : {}),
    };

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
        if (externalSignal.aborted) controller.abort();
        else externalSignal.addEventListener('abort', onExternalAbort);
    }

    // F22 fix (WP12): declared outside the try block, and always cleared in the `finally` below
    // -- previously `clearTimeout` only ran on the SUCCESS path (right after a resolved fetch),
    // so any rejection (a real network failure, or the caller's own cancellation via
    // `externalSignal`) left this 30s timer running uncleared. Harmless when the timeout itself
    // was what caused the rejection (the timer already fired), but a genuine leak for every
    // OTHER failure -- it fires 30s later and calls `controller.abort()` on an already-settled
    // controller, which does nothing useful but still costs a live timer for that whole window.
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    try {
        // Add 30-second timeout
        timeoutId = setTimeout(() => {
            timedOut = true;
            debugLog('error', `[API ${requestId}] TIMEOUT after 30s for: ${endpoint}`);
            controller.abort();
        }, 30000);

        const send = () => fetch(`${API_URL}${endpoint}`, {
            ...options,
            headers,
            signal: controller.signal,
        });
        const given = handed ? await handed : null;
        if (given && controller.signal.aborted) throw new DOMException('The operation was aborted', 'AbortError');
        let response = given ?? await send();
        // Only a read: a write that was refused is never repeated by itself.
        const retryInMs = (options.method ?? 'GET').toUpperCase() === 'GET' ? retryDelayMs(response) : null;
        if (retryInMs !== null) {
            await pause(retryInMs, controller.signal);
            response = await send();
        }
        while (pressKey && await isStillWorking(response)) {
            await pause(STILL_WORKING_MS, controller.signal);
            response = await send();
        }

        const elapsed = Date.now() - startTime;
        debugLog('log', `[API ${requestId}] Response received in ${elapsed}ms:`, {
            status: response.status,
            ok: response.ok,
            endpoint
        });

        if (!response.ok) {
            // Handle 401 Unauthorized globally. The session cookie is HttpOnly now (F06 fix,
            // WP05) so this can't clear it client-side -- an already-invalid/expired cookie is
            // harmless left in place; it keeps failing auth until overwritten by a fresh login
            // or it naturally expires.
            if (response.status === 401 && typeof window !== 'undefined') {
                // Never from a page meant for signed-out visitors (login itself, invitation and
                // password links, public forms): they would be thrown out of the page they need.
                if (!isPublicPagePath(window.location.pathname)) {
                    // A workspace limited to approved networks says so on the sign-in page.
                    const networkRefused = response.headers.get('x-auth-reason') === 'network';
                    window.location.href = loginPathFromHere(networkRefused ? { network: 'blocked' } : { expired: 'true' });
                }
            }

            // Parse error response
            let errorMessage = '';
            let errorData: any = {};

            try {
                const contentType = response.headers.get('content-type');
                if (contentType?.includes('application/json')) {
                    // Some routes answer a missing record with a bare `null`.
                    errorData = (await response.json()) ?? {};
                    const rawMessage = errorData.message || errorData.error || response.statusText;
                    errorMessage = Array.isArray(rawMessage) ? rawMessage.join(', ') : rawMessage;
                } else {
                    errorMessage = await response.text();
                }
                if (!errorMessage) errorMessage = response.statusText;
                if (pressKey && response.status === 409 && errorMessage.includes('Idempotency-Key')) errorMessage = KEY_REFUSED;
            } catch (e) {
                errorMessage = response.statusText;
            }

            debugLog('error', `[API ${requestId}] Error ${response.status} for ${endpoint}: ${errorMessage}`, {
                status: response.status,
                message: errorMessage,
                // Log full structured body from global exception filter
                body: errorData,
            });

            // Special handling for 403
            if (response.status === 403) {
                debugLog('warn', `[API ${requestId}] Permission denied:`, errorData?.message || errorMessage);
                // WP-10: an administrator-set temporary password must be replaced first; the server
                // refuses everything else until then.
                if (errorData?.code === 'PASSWORD_CHANGE_REQUIRED' && typeof window !== 'undefined' && window.location.pathname !== '/change-password') {
                    // A full navigation on purpose: this runs outside React and must drop the page's state.
                    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
                    window.location.href = '/change-password';
                }
            }

            // Create error with user-friendly message. A server error carries a reference
            // (round-2 plan O5) that support can find in the logs, so it's shown with the message.
            const friendly = ["DUPLICATE_RULE_BLOCK", "MODULE_DEPENDENCY", "MODULE_DISABLED", "USAGE_LIMIT_REACHED", "USER_MESSAGE"].includes(errorData.code) ? errorMessage : getUserFriendlyError({
                message: errorMessage,
                status: response.status,
                statusText: response.statusText,
            });
            const reference = response.status >= 500 && typeof errorData?.reference === "string" ? errorData.reference : null;
            const error: any = new Error(reference ? `${friendly} (reference ${reference})` : friendly);
            error.reference = reference;
            error.status = response.status;
            error.statusText = response.statusText;
            error.originalMessage = errorMessage;
            error.body = errorData;

            throw error;
        }

        const contentType = response.headers.get('content-type') || '';
        const data = contentType.includes('application/json')
            ? await response.json()
            : await response.text();
        debugLog('log', `[API ${requestId}] Data parsed successfully:`, {
            isArray: Array.isArray(data),
            keys: data !== null && typeof data === 'object' ? Object.keys(data).slice(0, 5) : 'N/A'
        });

        if (options.method && !["GET", "HEAD"].includes(options.method.toUpperCase()) && Array.isArray(data?.duplicateWarnings)) {
            for (const warning of data.duplicateWarnings) toast.warning(`Saved with a duplicate match: ${warning.name}`);
        }
        return data;
    } catch (error: any) {
        const elapsed = Date.now() - startTime;
        const isAbort = error.name === 'AbortError';
        const isTimeout = isAbort && timedOut;
        const isExternalCancel = isAbort && !timedOut && !!externalSignal?.aborted;
        debugLog('error', `[API ${requestId}] ${isTimeout ? 'TIMEOUT' : isExternalCancel ? 'CANCELLED' : 'Fetch failed'} after ${elapsed}ms:`, {
            name: error.name,
            message: error.message,
            status: error.status,
            endpoint,
        });
        if (isTimeout) {
            const timeoutError: any = new Error('Request timed out. Please try again.');
            timeoutError.status = 408;
            throw timeoutError;
        }
        // A caller-initiated cancellation (e.g. the user changed filters/tabs before this
        // request resolved) is expected, not a failure -- rethrown as-is (still a real
        // AbortError) so callers can recognize and silently ignore it, matching the standard
        // `if (error.name !== "AbortError") ...` convention rather than getting a misleading
        // "Request timed out" or generic network-error message for something they caused on
        // purpose.
        if (isExternalCancel) throw error;
        if (error instanceof TypeError && error.message === 'Failed to fetch') {
            throw createNetworkError(endpoint);
        }
        throw error;
    } finally {
        clearTimeout(timeoutId);
        externalSignal?.removeEventListener('abort', onExternalAbort);
    }
}
