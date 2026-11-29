type QueuedTask = { start: () => void; reject: (error: Error) => void; signal: AbortSignal; cleanup: () => void };

/** Queue a full layer without submitting every branch to a provider at once. */
export function createScenePrefetchQueue(concurrency = 2) {
  const queue: QueuedTask[] = [];
  let running = 0;
  const limit = Math.max(1, Math.floor(concurrency));
  function pump() {
    while (running < limit && queue.length) {
      const task = queue.shift()!;
      if (task.signal.aborted) {
        task.cleanup();
        task.reject(new DOMException("aborted", "AbortError"));
        continue;
      }
      running++;
      task.start();
    }
  }
  return {
    schedule<T>(work: () => Promise<T>, signal: AbortSignal): { promise: Promise<T>; promote: () => void } {
      let task!: QueuedTask;
      const promise = new Promise<T>((resolve, reject) => {
        const onAbort = () => {
          const index = queue.indexOf(task);
          if (index < 0) return; // An accepted request keeps its slot until it settles.
          queue.splice(index, 1);
          task.cleanup();
          reject(new DOMException("aborted", "AbortError"));
        };
        task = {
          signal,
          reject,
          cleanup: () => signal.removeEventListener("abort", onAbort),
          start: () => {
            Promise.resolve().then(work).then(resolve, reject).finally(() => {
              task.cleanup();
              running--;
              pump();
            });
          },
        };
        signal.addEventListener("abort", onAbort, { once: true });
        queue.push(task);
        // Defer until the caller has registered its promise in the pool.
        queueMicrotask(pump);
      });
      return {
        promise,
        promote: () => {
          const index = queue.indexOf(task);
          if (index > 0) queue.unshift(queue.splice(index, 1)[0]!);
          pump();
        },
      };
    },
  };
}
