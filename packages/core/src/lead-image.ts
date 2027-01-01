/**
 * The picture that stands for an article in a list.
 *
 * Takes the body's `<img>` tags, in order, and picks the first one a person
 * would see. A pixel that only counts readers is often the very first, so a
 * tag that states a size too small to look at is passed over.
 */
export function leadImage(tags: readonly string[]): string | null {
  for (const tag of tags) {
    const src = attribute(tag, "src");
    if (!src || !/^https?:\/\//i.test(src)) continue;
    const sizes = [attribute(tag, "width"), attribute(tag, "height")];
    if (sizes.some((size) => size !== null && Number.parseInt(size, 10) < MIN_PICTURE_SIZE))
      continue;
    return src;
  }
  return null;
}

/** Smaller than this is a pixel, an emoji or an icon. */
export const MIN_PICTURE_SIZE = 40;

function attribute(tag: string, name: string): string | null {
  const match = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  const value = match?.[1] ?? match?.[2] ?? match?.[3];
  return value === undefined ? null : decodeAmpersands(value).trim();
}

/** The one entity a URL in an attribute has to use. */
function decodeAmpersands(value: string): string {
  return value.replace(/&(?:amp|#38|#x26);/gi, "&");
}
