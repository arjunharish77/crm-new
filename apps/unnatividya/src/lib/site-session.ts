import { cache } from "react";
import { query } from "@/lib/db";
import { DEFAULT_SESSION, isSessionLabel } from "@/lib/session-label";

// Q12 (facts plan Wave 3): the admission session shown across the site, set once in the CMS
// (Fees & eligibility). Read once per request; if the setting can't be read, the default is used.
export const SESSION_SETTING_KEY = "site.currentSession";

export const getCurrentSession = cache(async () => {
  try {
    const value = (await query<{ value: unknown }>("select value from site_setting where key=$1", [SESSION_SETTING_KEY])).rows[0]?.value;
    return isSessionLabel(value) ? value : DEFAULT_SESSION;
  } catch { return DEFAULT_SESSION; }
});
