import createDOMPurify, { type Config, type WindowLike } from "dompurify";

import { t } from "../i18n.ts";

/**
 * What a feed sends, made fit to stand in this page.
 *
 * It is written by strangers and shown on the origin that the daemon's API is
 * on, so a script in it could do everything the reader can. DOMPurify takes
 * scripts out; the page's Content-Security-Policy would not run one that got
 * through (apps/daemon/src/ui.ts).
 *
 * Its looks go too: fixed colours and widths that suited the original page make
 * an article unreadable in the dark or on a phone.
 */

const ARTICLE: Config = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "option", "dialog"],
  // srcset is dropped because only src was made absolute when it was fetched.
  FORBID_ATTR: ["style", "class", "id", "name", "bgcolor", "color", "face", "align", "srcset"],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
};

/** PGroonga wraps the words that matched in <span class="keyword">. */
const SNIPPET: Config = { ALLOWED_TAGS: ["span"], ALLOWED_ATTR: ["class"] };

export function createSanitizer(window: WindowLike) {
  const purifier = createDOMPurify(window);
  purifier.addHook("uponSanitizeElement", (node) => replaceFrame(node as Element));
  purifier.addHook("beforeSanitizeAttributes", (node) => loadLazyImage(node));
  purifier.addHook("afterSanitizeAttributes", (node) => tameLinksAndMedia(node));
  return {
    article: (html: string): string => purifier.sanitize(html, ARTICLE) as string,
    snippet: (html: string): string => purifier.sanitize(html, SNIPPET) as string,
  };
}

/** A frame would run another site here. A video is still worth a link to it. */
function replaceFrame(node: Element): void {
  if (node.nodeName !== "IFRAME") return;
  const src = node.getAttribute("src") ?? "";
  const address = src.startsWith("//") ? `https:${src}` : src;
  if (!/^https?:\/\//i.test(address) || !URL.canParse(address)) return;
  const link = node.ownerDocument.createElement("a");
  link.setAttribute("href", address);
  link.textContent = t.embedded(new URL(address).hostname);
  node.before(link);
}

/** Sites that load pictures by script leave the address in another attribute. */
function loadLazyImage(node: Element): void {
  if (node.nodeName !== "IMG") return;
  const src = node.getAttribute("src") ?? "";
  if (/^https?:/i.test(src)) return;
  const lazy = node.getAttribute("data-src") ?? node.getAttribute("data-original") ?? "";
  if (/^https?:\/\//i.test(lazy)) node.setAttribute("src", lazy);
}

function tameLinksAndMedia(node: Element): void {
  if (node.nodeName === "A") {
    // A link within the original page leads nowhere here.
    if (!/^(https?|mailto):/i.test(node.getAttribute("href") ?? "")) node.removeAttribute("href");
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
  if (node.nodeName === "IMG") {
    node.setAttribute("loading", "lazy");
    node.setAttribute("decoding", "async");
  }
  if (node.nodeName === "VIDEO" || node.nodeName === "AUDIO") {
    node.removeAttribute("autoplay");
    node.setAttribute("controls", "");
    node.setAttribute("preload", "none");
  }
}

let sanitizer: ReturnType<typeof createSanitizer> | undefined;
/** The one for this page. Made on first use, as tests bring a window of their own. */
export function sanitize(): ReturnType<typeof createSanitizer> {
  sanitizer ??= createSanitizer(window as unknown as WindowLike);
  return sanitizer;
}
