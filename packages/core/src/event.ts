/** What every recorded event has, whatever it is about. */
export type EventStamp = { eventId: string; at: Date };

/** The order of events: by `at`, ties broken by `event_id`. */
export function compareEvents(a: EventStamp, b: EventStamp): number {
  const difference = a.at.getTime() - b.at.getTime();
  if (difference !== 0) return difference;
  if (a.eventId === b.eventId) return 0;
  return a.eventId < b.eventId ? -1 : 1;
}
