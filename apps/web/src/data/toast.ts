import { createStore } from "./store.ts";

export type Toast = {
  id: number;
  text: string;
  action?: { label: string; run: () => void };
};

/** One at a time: the newest is the one that is about what was just done. */
export const toast = createStore<Toast | null>(null);

let last = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

export function say(text: string, action?: Toast["action"]): void {
  const id = ++last;
  toast.set({ id, text, ...(action ? { action } : {}) });
  clearTimeout(timer);
  timer = setTimeout(() => toast.set(null), action ? 10_000 : 3_000);
}

export function dismissToast(): void {
  clearTimeout(timer);
  toast.set(null);
}
