/**
 * A timeout that can be held.
 *
 * A request waits its turn at a host before it goes out, and that wait says
 * nothing about the site: counted, it fails every feed past the first few of a
 * host that serves many.
 */
export type Deadline = {
  /** Aborts once the time is up, not counting the time it was held. */
  signal: AbortSignal;
  /** Stop the clock until `resume`. Calls nest. */
  hold: () => void;
  resume: () => void;
};

export function createDeadline(ms: number): Deadline {
  const controller = new AbortController();
  let left = ms;
  let holds = 0;
  let startedAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const start = () => {
    startedAt = performance.now();
    timer = setTimeout(
      () => controller.abort(new DOMException(`timed out after ${ms} ms`, "TimeoutError")),
      left,
    );
    // Like AbortSignal.timeout: a clock nobody waits for keeps nothing alive.
    timer.unref();
  };
  start();

  return {
    signal: controller.signal,
    hold() {
      holds += 1;
      if (holds > 1) return;
      clearTimeout(timer);
      left = Math.max(0, left - (performance.now() - startedAt));
    },
    resume() {
      holds -= 1;
      if (holds === 0 && !controller.signal.aborted) start();
    },
  };
}
