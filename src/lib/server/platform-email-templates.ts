import { appBaseUrlString } from "@/lib/app-url";

// Communications P1 WP-10 (p1-4 Task P1-4.1; spec §9; E13; D03): the platform's own authentication
// and system emails as code-defined, versioned templates. Every intent records which template and
// version produced it, so a wording change must bump the version (the snapshot test pins v1).
//
// Rules, all enforced here rather than by callers:
// - No tracking: no open pixel, no click redirect, no utm parameters. The only image is the static
//   logo from APP_URL (platformLogoHtml), which identifies nobody. Links are never rewritten.
// - A link must point at this app (APP_URL) and at the one page its template is for; any other
//   scheme, host or path fails rendering (closed by default): PLATFORM_TEMPLATE_LINK_INVALID.
// - Variables are a fixed typed set per template. Text from people (names, workspace names) has
//   control characters removed, is shortened, and is HTML-escaped in the HTML part.
// - Callers never log the rendered result: it can carry a one-time link.
// - Senders are platform addresses only (LEDGER Q4/Q5), never a workspace's address in P1.

export type PlatformEmailCategory = "AUTHENTICATION" | "SYSTEM";
export type PlatformEmailPurpose = "AUTH_PASSWORD_RESET" | "AUTH_INVITE" | "SYSTEM_SECURITY_NOTICE";
export type MfaChange = "ENABLED" | "DISABLED" | "BACKUP_CODES_REGENERATED";
/** What happened at sign-in: a lock after wrong passwords (for so many minutes), or wrong codes after the right password. */
export type SignInAlert = { kind: "LOCKED"; minutes: number } | { kind: "WRONG_CODES" };

type TemplateVars = {
  "auth.password_reset": { name: string | null; link: string };
  "system.mfa_change": { name: string | null; change: MfaChange };
  "system.sign_in_alert": { name: string | null; alert: SignInAlert };
  "auth.invite": { name: string | null; link: string; workspaceName: string | null; inviterName: string | null; expiresInHours: number };
};
export type PlatformTemplateId = keyof TemplateVars;

export type RenderedPlatformEmail = {
  subject: string;
  text: string;
  html: string;
  templateId: PlatformTemplateId;
  templateVersion: number;
  category: PlatformEmailCategory;
  purpose: PlatformEmailPurpose;
};

export class PlatformTemplateError extends Error {}

// The app's public address (APP_URL), the only host a platform email may link to.
export function platformAppBaseUrl() {
  return appBaseUrlString();
}

// The logo at the top of platform emails (public/brand/logo-email.png): a static image, the same for
// every recipient, so it can't tell anyone that a message was opened. Same markup as before WP-10.
export function platformLogoHtml() {
  return `<p><img src="${platformAppBaseUrl()}/brand/logo-email.png" width="150" height="37" alt="Unnatify" style="display:block;border:0;outline:none"></p>`;
}

// LEDGER Q4/Q5 (owner answers 2026-12-13). The SES sender's IAM policy allows exactly these two
// From addresses (ses:FromAddress condition), so they are constants, not settings.
export const PLATFORM_FROM: Record<PlatformEmailCategory, string> = {
  AUTHENTICATION: "Unnatify <no-reply@auth.unnatify.com>",
  SYSTEM: "Unnatify <notifications@notify.unnatify.com>",
};

const SINGLE_ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

// Reply-To is a monitored support mailbox (input I4, address still to be given by the owner). Unset
// or not a single plain address: no Reply-To at all.
export function platformReplyTo(): string | undefined {
  const value = String(process.env.SYSTEM_EMAIL_REPLY_TO ?? "").trim();
  if (!value || value.length > 254 || !SINGLE_ADDRESS.test(value)) return undefined;
  return value.toLowerCase();
}

export function platformSender(category: PlatformEmailCategory): { from: string; replyTo?: string } {
  const replyTo = platformReplyTo();
  return replyTo ? { from: PLATFORM_FROM[category], replyTo } : { from: PLATFORM_FROM[category] };
}

export function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] as string);
}

// Text that came from a person: no control characters (so nothing can start a new header or line),
// single spaces, bounded length.
function cleanText(value: string | null | undefined, max: number): string | null {
  // eslint-disable-next-line no-control-regex
  let cleaned = String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim();
  // Doubled braces never reach a message (the unresolved-placeholder check below must only ever
  // fire for a template bug, not for someone's name).
  while (/\{\{|\}\}/.test(cleaned)) cleaned = cleaned.replace(/\{\{/g, "{").replace(/\}\}/g, "}");
  cleaned = cleaned.slice(0, max).trim();
  return cleaned || null;
}

function greetingFor(name: string | null) {
  const first = cleanText(name, 200)?.split(" ")[0] ?? null;
  return first ? `Hi ${first.slice(0, 60)},` : "Hi,";
}

const LINK_PATHS: Partial<Record<PlatformTemplateId, string>> = {
  "auth.password_reset": "/reset-password",
  "auth.invite": "/accept-invitation",
};

function assertAppLink(templateId: PlatformTemplateId, link: string) {
  const base = platformAppBaseUrl();
  let parsed: URL;
  let baseUrl: URL;
  try {
    parsed = new URL(link);
    baseUrl = new URL(base);
  } catch {
    throw new PlatformTemplateError("PLATFORM_TEMPLATE_LINK_INVALID");
  }
  const expectedPath = `${baseUrl.pathname.replace(/\/$/, "")}${LINK_PATHS[templateId]}`;
  if (
    !link.startsWith(`${base}/`) || parsed.origin !== baseUrl.origin || !["https:", "http:"].includes(parsed.protocol)
    || parsed.username || parsed.password || parsed.pathname !== expectedPath || /[\s"'<>]/.test(link)
  ) {
    throw new PlatformTemplateError("PLATFORM_TEMPLATE_LINK_INVALID");
  }
}

const MFA_CHANGE_SUBJECT: Record<MfaChange, string> = {
  ENABLED: "Two-factor sign-in was turned on",
  DISABLED: "Two-factor sign-in was turned off",
  BACKUP_CODES_REGENERATED: "New two-factor backup codes were created",
};

type Definition<K extends PlatformTemplateId> = {
  id: K;
  version: number;
  category: PlatformEmailCategory;
  purpose: PlatformEmailPurpose;
  render(vars: TemplateVars[K]): { subject: string; text: string; html: string };
};

// Version 1 texts: the reset and MFA texts are the ones sent before WP-10, moved verbatim.
const PASSWORD_RESET: Definition<"auth.password_reset"> = {
  id: "auth.password_reset",
  version: 1,
  category: "AUTHENTICATION",
  purpose: "AUTH_PASSWORD_RESET",
  render({ name, link }) {
    const greeting = greetingFor(name);
    return {
      subject: "Reset your password",
      text: `${greeting}\n\nSomeone asked to reset the password for your account. To choose a new password, open this link within the next hour:\n\n${link}\n\nThe link works once. If you didn't ask for this, you can ignore this email; your password hasn't changed.\n`,
      html: `${platformLogoHtml()}<p>${escapeHtml(greeting)}</p><p>Someone asked to reset the password for your account. To choose a new password, open this link within the next hour:</p><p><a href="${escapeHtml(link)}">Reset your password</a></p><p>The link works once. If you didn't ask for this, you can ignore this email; your password hasn't changed.</p>`,
    };
  },
};

const MFA_CHANGE: Definition<"system.mfa_change"> = {
  id: "system.mfa_change",
  version: 1,
  category: "SYSTEM",
  purpose: "SYSTEM_SECURITY_NOTICE",
  render({ name, change }) {
    const greeting = greetingFor(name);
    const subject = MFA_CHANGE_SUBJECT[change];
    if (!subject) throw new PlatformTemplateError("PLATFORM_TEMPLATE_VARIABLE_INVALID");
    return {
      subject,
      text: `${greeting}\n\n${subject} on your account just now. Other devices signed in as you were signed out.\n\nIf this wasn't you, reset your password straight away and ask your workspace administrator to reset your two-factor sign-in.\n`,
      html: `${platformLogoHtml()}<p>${escapeHtml(greeting)}</p><p>${escapeHtml(subject)} on your account just now. Other devices signed in as you were signed out.</p><p>If this wasn't you, reset your password straight away and ask your workspace administrator to reset your two-factor sign-in.</p>`,
    };
  },
};

// No link, as in every security notice: the person goes to the sign-in page the way they always do.
const SIGN_IN_ALERT: Definition<"system.sign_in_alert"> = {
  id: "system.sign_in_alert",
  version: 1,
  category: "SYSTEM",
  purpose: "SYSTEM_SECURITY_NOTICE",
  render({ name, alert }) {
    const greeting = greetingFor(name);
    if (!["LOCKED", "WRONG_CODES"].includes(alert.kind) || (alert.kind === "LOCKED" && !(Number.isInteger(alert.minutes) && alert.minutes > 0))) throw new PlatformTemplateError("PLATFORM_TEMPLATE_VARIABLE_INVALID");
    const minutes = alert.kind === "LOCKED" ? (alert.minutes === 1 ? "1 minute" : `${alert.minutes} minutes`) : "";
    const [subject, ...paragraphs] = alert.kind === "LOCKED"
      ? [
        "Too many wrong passwords for your account",
        `Somebody typed a wrong password for your account several times. For up to ${minutes}, nobody can sign in to it from the place where that happened. You can still sign in from anywhere else.`,
        "If it was you, wait, or choose a new password with \"Forgot password?\" on the sign-in page. A new password ends the lock straight away. An admin of your workspace can also unlock your account.",
        "If it wasn't you, nobody got in and you don't have to do anything. Tell an admin of your workspace if this keeps happening.",
      ]
      : [
        "Wrong two-factor codes for your account",
        "Somebody typed the right password for your account, and then a wrong two-factor code five times. Those tries didn't get in.",
        "If it wasn't you, somebody knows your password. Choose a new one now with \"Forgot password?\" on the sign-in page, and tell an admin of your workspace.",
        "If it was you, check that your phone sets its time automatically, or use one of your backup codes.",
      ];
    return {
      subject,
      text: `${[greeting, ...paragraphs].join("\n\n")}\n`,
      html: `${platformLogoHtml()}${[greeting, ...paragraphs].map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`).join("")}`,
    };
  },
};

function durationText(hours: number) {
  if (!Number.isInteger(hours) || hours < 1 || hours > 24 * 14) throw new PlatformTemplateError("PLATFORM_TEMPLATE_VARIABLE_INVALID");
  if (hours % 24 === 0) return hours === 24 ? "day" : `${hours / 24} days`;
  return hours === 1 ? "hour" : `${hours} hours`;
}

const INVITE: Definition<"auth.invite"> = {
  id: "auth.invite",
  version: 1,
  category: "AUTHENTICATION",
  purpose: "AUTH_INVITE",
  render({ name, link, workspaceName, inviterName, expiresInHours }) {
    const greeting = greetingFor(name);
    const workspace = cleanText(workspaceName, 80);
    const inviter = cleanText(inviterName, 80);
    const within = durationText(expiresInHours);
    const target = workspace ? `${workspace} on Unnatify` : "Unnatify";
    const opening = inviter ? `${inviter} invited you to join ${target}.` : `You've been invited to join ${target}.`;
    const instruction = `To set your password and sign in, open this link within the next ${within}:`;
    const closing = "The link works once. If you weren't expecting this invitation, you can ignore this email.";
    return {
      subject: workspace ? `You're invited to join ${workspace} on Unnatify` : "You're invited to Unnatify",
      text: `${greeting}\n\n${opening} ${instruction}\n\n${link}\n\n${closing}\n`,
      html: `${platformLogoHtml()}<p>${escapeHtml(greeting)}</p><p>${escapeHtml(opening)} ${escapeHtml(instruction)}</p><p><a href="${escapeHtml(link)}">Set your password</a></p><p>${escapeHtml(closing)}</p>`,
    };
  },
};

export const PLATFORM_TEMPLATES = {
  "auth.password_reset": PASSWORD_RESET,
  "system.mfa_change": MFA_CHANGE,
  "system.sign_in_alert": SIGN_IN_ALERT,
  "auth.invite": INVITE,
} as const satisfies { [K in PlatformTemplateId]: Definition<K> };

export function renderPlatformTemplate<K extends PlatformTemplateId>(id: K, vars: TemplateVars[K]): RenderedPlatformEmail {
  const definition = PLATFORM_TEMPLATES[id] as Definition<K> | undefined;
  if (!definition) throw new PlatformTemplateError("PLATFORM_TEMPLATE_UNKNOWN");
  if ("link" in vars) assertAppLink(id, (vars as { link: string }).link);
  const rendered = definition.render(vars);
  // Defence in depth: nothing of a template engine left behind.
  if (/\{\{|\}\}/.test(rendered.subject + rendered.text + rendered.html)) throw new PlatformTemplateError("PLATFORM_TEMPLATE_UNRESOLVED");
  return { ...rendered, templateId: id, templateVersion: definition.version, category: definition.category, purpose: definition.purpose };
}
