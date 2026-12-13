const STANDARD_UTM = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"];

// Public payloads are untrusted: keep the standard utm keys first, then a few extras, each value short.
export function cleanUtmParams(payload: Record<string, unknown>, maxKeys = 10): Record<string, string> {
  const out: Record<string, string> = {};
  const take = (key: string) => {
    const value = payload[key];
    if (typeof value === "string" && !(key in out) && Object.keys(out).length < maxKeys) out[key] = value.slice(0, 200);
  };
  for (const key of STANDARD_UTM) take(key);
  for (const key of Object.keys(payload)) if (key.startsWith("utm_") && key.length <= 50) take(key);
  return out;
}
