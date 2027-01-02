/**
 * Pictures and what of them is on the screen, for a DOM that loads nothing and
 * has no layout: both are as the test says.
 */

/** What was asked for, by address. */
const pictures = new Map<string, FakeImage>();

class FakeImage {
  naturalWidth = 0;
  naturalHeight = 0;
  complete = false;
  onerror: (() => void) | null = null;
  set src(url: string) {
    pictures.set(url, this);
  }
  arrive(width = 300, height = 400): void {
    Object.assign(this, { naturalWidth: width, naturalHeight: height, complete: true });
  }
  fail(): void {
    this.complete = true;
    this.onerror?.();
  }
}

type Tell = (entries: unknown[]) => void;
const watchers = new Set<FakeObserver>();

class FakeObserver {
  readonly watched = new Set<Element>();
  constructor(readonly tell: Tell) {
    watchers.add(this);
  }
  observe(element: Element): void {
    // Also after disconnect(), as in a browser.
    watchers.add(this);
    this.watched.add(element);
  }
  unobserve(element: Element): void {
    this.watched.delete(element);
  }
  disconnect(): void {
    this.watched.clear();
    watchers.delete(this);
  }
}

/** What the browser says to whoever watches this element. */
function see(target: Element, intersectionRatio: number): void {
  const entry = {
    target,
    isIntersecting: true,
    intersectionRatio,
    intersectionRect: { height: 100 },
    rootBounds: { height: 800 },
  };
  for (const { tell, watched } of watchers) if (watched.has(target)) tell([entry]);
}

export function installPictures() {
  const before = { Image: globalThis.Image, IntersectionObserver: globalThis.IntersectionObserver };
  Object.assign(globalThis, { Image: FakeImage, IntersectionObserver: FakeObserver });
  pictures.clear();
  return { pictures, see, uninstall: () => void Object.assign(globalThis, before) };
}
