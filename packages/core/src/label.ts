/**
 * Labels: the names a person files subscriptions under.
 *
 * A label is a value, not a thing of its own. It has no id and no settings, it
 * exists for as long as one subscription carries it, and two labels are the
 * same label when their normalised names are equal. That is what lets a
 * subscription's events carry its labels whole, with nothing beside them to
 * keep in step.
 */

/**
 * The stored form of a label name, or null when nothing is left of it.
 *
 * Whitespace is collapsed and the text is composed (NFC), so the same name
 * typed on two systems, or wrapped across lines in an OPML file, is one label.
 * Case is kept and counts: "AI" and "ai" are two labels.
 */
export function normalizeLabel(name: string): string | null {
  const collapsed = name.normalize("NFC").replace(/\s+/gu, " ").trim();
  return collapsed === "" ? null : collapsed;
}

/** A set of labels in its stored form: normalised, each once, in a fixed order. */
export function normalizeLabels(names: Iterable<string>): string[] {
  const labels = new Set<string>();
  for (const name of names) {
    const label = normalizeLabel(name);
    if (label !== null) labels.add(label);
  }
  // Code-unit order rather than a locale's, so the same set is the same array
  // on every machine.
  return [...labels].sort();
}

/** What to change about a set of labels. Whatever is not named stays. */
export type LabelChange = { add?: string[] | undefined; remove?: string[] | undefined };

/**
 * Apply a change. Expressed as names to add and remove rather than as the new
 * set, so two clients editing one subscription do not undo each other. A name
 * in both lists ends up present.
 */
export function changeLabels(current: Iterable<string>, change: LabelChange): string[] {
  const removed = new Set(normalizeLabels(change.remove ?? []));
  const kept = normalizeLabels(current).filter((label) => !removed.has(label));
  return normalizeLabels([...kept, ...(change.add ?? [])]);
}
