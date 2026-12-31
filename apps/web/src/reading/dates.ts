/** Dates as a reader needs them: how long ago in a list, exactly in an article. */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function shortAge(iso: string, locale: string, now = Date.now()): string {
  const at = new Date(iso);
  const age = now - at.getTime();
  const ago = new Intl.RelativeTimeFormat(locale, { style: "narrow", numeric: "auto" });
  if (age < HOUR) return ago.format(-Math.max(0, Math.floor(age / MINUTE)), "minute");
  if (age < DAY) return ago.format(-Math.floor(age / HOUR), "hour");
  const sameYear = at.getFullYear() === new Date(now).getFullYear();
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  }).format(at);
}

export function fullDate(iso: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: "long", timeStyle: "short" }).format(
    new Date(iso),
  );
}

/** The day a list row belongs to, in the reader's time zone. */
export function dayOf(iso: string): string {
  const at = new Date(iso);
  return `${at.getFullYear()}-${at.getMonth() + 1}-${at.getDate()}`;
}

/** The heading over that day: "today" and "yesterday" by name. */
export function dayHeading(iso: string, locale: string, now = Date.now()): string {
  const at = new Date(iso);
  const day = new Intl.DateTimeFormat(locale, {
    month: "long",
    day: "numeric",
    weekday: "short",
    ...(at.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }),
  }).format(at);
  const midnight = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate());
  // Rounded, because a day on which the clocks change is not 24 hours long.
  const ago = Math.round((+midnight(new Date(now)) - +midnight(at)) / DAY);
  if (ago !== 0 && ago !== 1) return day;
  const name = new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-ago, "day");
  return `${name}  ${day}`;
}
