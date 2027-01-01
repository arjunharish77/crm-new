/**
 * Converts technical API errors into user-friendly messages
 */

export interface ApiError {
    message: string;
    status?: number;
    statusText?: string;
}

const TECHNICAL = /_|--|[a-z][A-Z]|\b(?:undefined|null|NaN|Error|Exception|SQL|JSON|jwt|query|column|relation|constraint)\b/;
// Words of whoever calls our API, or of a checking library: only looked at in text without a full stop.
const FOR_PROGRAMS = /\b(?:tenant|payload|ids|array|items array|Idempotency-Key|cron|signature|timestamp|request body|Body must|not accessible|expected|received|unexpected|Invalid input|token)\b/i;

/**
 * A refusal written for the person reading it, ready to show: whole sentences, no codes or field names.
 * Our routes mostly end those with a full stop ("Pause the campaign to change who dials it."); one without
 * ("This download link has expired") gets its full stop here. Null for technical text ("queueId is
 * required", CASE_NOT_FOUND, what the database or a parser says).
 */
export function plainSentence(message: string): string | null {
    if (message.length > 400 || !/^["“\p{Lu}\d]/u.test(message) || TECHNICAL.test(message)) return null;
    const words = message.split(/\s+/).length;
    if (/[.!?]$/.test(message)) return words >= 3 ? message : null;
    return words >= 4 && /[\p{L}\d)"”]$/u.test(message) && !FOR_PROGRAMS.test(message) ? `${message}.` : null;
}

/**
 * Maps HTTP status codes and error messages to user-friendly text
 */
export function getUserFriendlyError(error: ApiError | Error | any): string {
    // If error is a string, return it
    if (typeof error === 'string') {
        return error;
    }

    let message = error?.message || '';

    // Handle array of messages (e.g., from NestJS validation)
    if (Array.isArray(message)) {
        message = message.join(', ');
    }

    // Ensure message is a string before proceeding
    if (typeof message !== 'string') {
        message = String(message);
    }

    const status = error?.status;

    // Our own words say more than the general text for the status. Not for a sign-out (401) or a fault of
    // the server (5xx), whose text may be anything.
    const ours = status >= 400 && status < 500 && status !== 401 ? plainSentence(message) : null;
    // The web server refuses a too large request by itself, with no text or only the status's English name.
    if (status === 413 && (!ours || /^(?:Request Entity|Payload|Content) Too Large/i.test(message))) return 'This is too large to send. Make it smaller and try again.';
    if (ours) return ours;

    // Check for specific error patterns in message
    if (message.includes('already exists') || message.includes('duplicate') || message.includes('Unique constraint')) {
        return 'This item already exists. Please use a different value.';
    }

    if (message.includes('not found') || message.includes('does not exist')) {
        return 'The requested item could not be found.';
    }

    if (message.includes('unauthorized') || message.toLowerCase().includes('jwt') || message.includes('token')) {
        return 'Your session has expired. Please log in again.';
    }

    if (message.includes('forbidden') || message.includes('permission')) {
        return "You don't have permission to perform this action.";
    }

    if (message.includes('validation') || message.includes('invalid input')) {
        return 'Please check your input and try again.';
    }

    // Check HTTP status codes
    switch (status) {
        case 400:
            return 'Please check your input and try again.';
        case 401:
            return 'Your session has expired. Please log in again.';
        case 403:
            return "You don't have permission to perform this action.";
        case 404:
            return 'The requested item could not be found.';
        case 409:
            return 'This item already exists. Please use a different value.';
        case 422:
            return 'The data you provided is invalid. Please check and try again.';
        case 429:
            return 'Too many requests. Please wait a moment and try again.';
        case 500:
        case 502:
        case 503:
        case 504:
            return 'Something went wrong on our end. Please try again later.';
        default:
            break;
    }

    // If message seems user-friendly already (no technical jargon), return it
    if (message && !message.includes('Error:') && !message.includes('Exception') && message.length < 100) {
        return message;
    }

    // Fallback
    return 'An unexpected error occurred. Please try again.';
}

/**
 * Formats error message for form field validation
 */
export function getFieldError(error: any, fieldName: string): string {
    if (error?.errors?.[fieldName]) {
        return error.errors[fieldName];
    }
    return `Invalid ${fieldName}`;
}

/** Why a list is empty: a filter that can't be used is named, anything else gets the list's own words. */
export function listErrorMessage(error: any, fallback: string): string {
    return error?.body?.code === "FILTER_UNSUPPORTED" && error.message ? error.message : fallback;
}
