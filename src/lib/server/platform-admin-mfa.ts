// Platform admins can open and change every workspace, so their platform powers need two-factor.
// One rule for requests (auth.ts) and for background work that acts as a person (acting-user.ts).

// Local development (and the API regression smoke) can waive it; production can't.
export function platformAdminMfaWaived() {
  return process.env.NODE_ENV !== "production" && process.env.ALLOW_PLATFORM_ADMIN_WITHOUT_MFA === "true";
}

/** A platform admin who has not turned two-factor on yet: an ordinary signed-in user until they do. */
export function isPlatformAdminMfaPending(user: { isPlatformAdmin?: boolean | null; mfaEnabled?: boolean | null }) {
  return !!user.isPlatformAdmin && !user.mfaEnabled && !platformAdminMfaWaived();
}
