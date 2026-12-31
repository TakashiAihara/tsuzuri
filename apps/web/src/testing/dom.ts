import { JSDOM } from "jsdom";

/**
 * A page for the UI to run in, without a browser.
 *
 * It has no layout: nothing scrolls and nothing has a size. What a key leads to
 * is tested here, and what that looks like in e2e/.
 */
export function installDom(url: string): () => void {
  const { window } = new JSDOM("<!doctype html><div id=root></div>", {
    url,
    pretendToBeVisual: true,
  });
  Object.assign(window, {
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    scrollTo() {},
    scrollBy() {},
  });
  window.Element.prototype.scrollIntoView = () => {};
  class Observer {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const globals: Record<string, unknown> = {
    window,
    self: window,
    scrollTo: () => {},
    IntersectionObserver: Observer,
    ResizeObserver: Observer,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const name of [
    "document",
    "navigator",
    "location",
    "history",
    "localStorage",
    "sessionStorage",
    "EventTarget",
    "Element",
    "HTMLElement",
    "HTMLIFrameElement",
    "HTMLInputElement",
    "DocumentFragment",
    "Node",
    "NodeFilter",
    "MutationObserver",
    "Event",
    "CustomEvent",
    "KeyboardEvent",
    "MouseEvent",
    "FormData",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "CSS",
  ]) {
    globals[name] = (window as unknown as Record<string, unknown>)[name] ?? { escape: String };
  }

  const before = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }
  return () => {
    for (const [name, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
    window.close();
  };
}
