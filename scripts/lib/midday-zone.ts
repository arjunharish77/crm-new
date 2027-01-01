/** A time zone in which it is about one in the afternoon now, for checks that call somebody: calls aren't allowed at night, and a check may run at any hour. */
export function middayZone(now = new Date()): string {
  const ahead = 13 - now.getUTCHours();
  // The sign of these zones is the other way round: Etc/GMT-5 is five hours ahead of UTC.
  return ahead === 0 ? "Etc/GMT" : `Etc/GMT${ahead > 0 ? "-" : "+"}${Math.abs(ahead)}`;
}
