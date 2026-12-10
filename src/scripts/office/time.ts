/**
 * When the office shows its evening photograph: from 19:00 to 06:00 on the
 * visitor's own clock (only if site.yaml names one: office.plates.evening).
 * The page decides once, as it loads.
 */
export const EVENING_FROM = 19;
export const EVENING_UNTIL = 6;

/** Whether `date`, read in the visitor's time zone, is in the evening or the night. */
export function isEvening(date: Date = new Date()): boolean {
  const hour = date.getHours();
  return hour >= EVENING_FROM || hour < EVENING_UNTIL;
}
