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
  FORBID_TAGS: [
    ...["style", "form", "input", "button", "textarea", "select", "option", "dialog"],
    ...["canvas", "marquee"],
  ],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
};

/**
 * The attributes that say something about the text. A list of what stays,
 * because the rest is not only looks: a role, a tabindex or an accesskey would
 * have the page take a paragraph for one of its own menus. srcset is not here
 * because only src was made absolute when it was fetched.
 */
const KEPT = new Set([
  ...["href", "src", "alt", "title", "lang", "dir", "datetime", "cite"],
  ...["colspan", "rowspan", "headers", "scope", "start", "reversed", "value", "open"],
  ...["poster", "controls", "kind", "srclang", "label", "type"],
]);
/** Where the size is known, the text does not jump when the picture arrives. */
const SIZED = new Set(["IMG", "VIDEO"]);

/** The search wraps the words that matched in <span class="keyword">. */
const SNIPPET: Config = { ALLOWED_TAGS: ["span"], ALLOWED_ATTR: ["class"] };

export function createSanitizer(window: WindowLike) {
  const purifier = createDOMPurify(window);
  const plain = createDOMPurify(window);
  purifier.addHook("uponSanitizeElement", (node) => replaceFrame(node as Element));
  purifier.addHook("beforeSanitizeAttributes", (node) => loadLazyImage(node));
  purifier.addHook("uponSanitizeAttribute", (node, data) => {
    const isSize = data.attrName === "width" || data.attrName === "height";
    if (!KEPT.has(data.attrName) && !(isSize && SIZED.has(node.nodeName))) data.keepAttr = false;
  });
  purifier.addHook("afterSanitizeAttributes", (node) => tameLinksAndMedia(node));
  return {
    article: (html: string): string => purifier.sanitize(html, ARTICLE) as string,
    snippet: (html: string): string => plain.sanitize(html, SNIPPET) as string,
  };
}

/**
 * An address on the web, encoded, or null. Encoded it has no markup in it, and
 * one that has any all the same is not worth following.
 */
function webAddress(text: string): string | null {
  const address = text.startsWith("//") ? `https:${text}` : text;
  if (!URL.canParse(address)) return null;
  const { protocol, href } = new URL(address);
  if (protocol !== "https:" && protocol !== "http:") return null;
  return /[<>"]/.test(href) ? null : href;
}

/** A frame would run another site here. A video is still worth a link to it. */
function replaceFrame(node: Element): void {
  if (node.nodeName !== "IFRAME") return;
  const address = webAddress(node.getAttribute("src") ?? "");
  if (!address) return;
  const link = node.ownerDocument.createElement("a");
  link.setAttribute("href", address);
  // It stands before the frame, where the hooks have already been.
  openElsewhere(link);
  link.textContent = t.embedded(new URL(address).hostname);
  node.before(link);
}

/** Sites that load pictures by script leave the address in another attribute. */
function loadLazyImage(node: Element): void {
  if (node.nodeName !== "IMG") return;
  const src = node.getAttribute("src") ?? "";
  if (/^https?:/i.test(src)) return;
  const lazy = webAddress(
    node.getAttribute("data-src") ?? node.getAttribute("data-original") ?? "",
  );
  if (lazy) node.setAttribute("src", lazy);
}

function openElsewhere(link: Element): void {
  link.setAttribute("target", "_blank");
  link.setAttribute("rel", "noopener noreferrer");
}

function tameLinksAndMedia(node: Element): void {
  if (node.nodeName === "A") {
    // A link within the original page leads nowhere here.
    if (!/^(https?|mailto):/i.test(node.getAttribute("href") ?? "")) node.removeAttribute("href");
    openElsewhere(node);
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

/**
 * A cleaned body without the first image from this address, nor the paragraph
 * that held nothing else. To be cleaned again: markup that was put together
 * anew is not what was cleaned.
 */
export function withoutImage(html: string, address: string): string {
  const template = document.createElement("template");
  template.innerHTML = html;
  let gone: Element | null | undefined = [...template.content.querySelectorAll("img")].find(
    (image) => webAddress(image.getAttribute("src") ?? "") === webAddress(address),
  );
  while (gone) {
    const parent: Element | null = gone.parentElement;
    gone.remove();
    gone = parent && !parent.textContent?.trim() && !parent.firstElementChild ? parent : null;
  }
  return template.innerHTML.trim();
}
