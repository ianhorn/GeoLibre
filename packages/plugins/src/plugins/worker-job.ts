/** One job for one worker: progress, a result or a failure, and an end to it at any time. */

/** What the worker posts back: any number of progress messages, then one result. */
export type WorkerReply<Result, Problem extends string> =
  | { type: "progress"; done: number; total: number }
  | { type: "done"; result: Result }
  | { type: "failed"; message: string; problem?: Problem };

export interface WorkerJobOptions {
  onProgress?: (done: number, total: number) => void;
  /** Ends the work at once. */
  signal?: AbortSignal;
}

/**
 * Gives a new worker its one job, and ends it on the reply.
 *
 * @param start - Makes the worker.
 * @param request - The message it waits for.
 * @param problemError - The error for a failure the worker could name.
 * @param options - Progress, and a signal to cancel.
 */
export function runWorkerJob<Result, Problem extends string>(
  start: () => Worker,
  request: unknown,
  problemError: (problem: Problem, message: string) => Error,
  { onProgress, signal }: WorkerJobOptions = {},
): Promise<Result> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = start();
    const settle = (finish: () => void): void => {
      worker.terminate();
      signal?.removeEventListener("abort", onAbort);
      finish();
    };
    const onAbort = (): void => settle(() => reject(signal?.reason));
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.addEventListener("message", (event: MessageEvent<WorkerReply<Result, Problem>>) => {
      const reply = event.data;
      if (reply.type === "progress") onProgress?.(reply.done, reply.total);
      else if (reply.type === "done") settle(() => resolve(reply.result));
      else {
        const { problem, message } = reply;
        settle(() => reject(problem ? problemError(problem, message) : new Error(message)));
      }
    });
    // Also where running out of memory while compressing ends up.
    worker.addEventListener("error", (event) =>
      settle(() => reject(new Error(event.message || "Reading the file failed."))),
    );
    worker.postMessage(request);
  });
}
