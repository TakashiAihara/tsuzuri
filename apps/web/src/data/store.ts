import { useSyncExternalStore } from "react";

/** A value outside React that components can follow. */
export type Store<T> = {
  get: () => T;
  set: (next: T | ((current: T) => T)) => void;
  subscribe: (listener: () => void) => () => void;
};

export function createStore<T>(initial: T): Store<T> {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next) => {
      value = typeof next === "function" ? (next as (current: T) => T)(value) : next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The same, kept in this browser. `parse` gets whatever was stored, or undefined. */
export function createStored<T>(key: string, parse: (stored: unknown) => T): Store<T> {
  const read = (): T => {
    try {
      return parse(JSON.parse(localStorage.getItem(key) ?? "null") ?? undefined);
    } catch {
      return parse(undefined);
    }
  };
  const store = createStore(read());
  // Another tab changed it.
  window.addEventListener("storage", (event) => {
    if (event.key === key) store.set(read());
  });
  return {
    ...store,
    set: (next) => {
      store.set(next);
      try {
        localStorage.setItem(key, JSON.stringify(store.get()));
      } catch {
        // Storage may be switched off or full. The setting then lasts as long as the page.
      }
    },
  };
}

export function useStore<T>(store: Store<T>): T {
  return useSyncExternalStore(store.subscribe, store.get);
}
