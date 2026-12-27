/** Runs `copc-subset.worker.ts` from the main thread. */
import { type CopcSubset, CopcSubsetError } from "./copc-subset";
import type { CopcSubsetWorkerRequest, CopcSubsetWorkerResponse } from "./copc-subset.worker";

/**
 * Makes a LAZ file of the wanted points of a remote COPC file.
 *
 * @param request - The file's address, the filter and the clip area.
 * @param options - Progress in bytes, and a signal that ends the work at once.
 * @returns The file and what was kept.
 */
export function runCopcSubset(
  request: CopcSubsetWorkerRequest,
  options: { onProgress?: (done: number, total: number) => void; signal?: AbortSignal } = {},
): Promise<CopcSubset> {
  const { signal, onProgress } = options;
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(new URL("./copc-subset.worker.ts", import.meta.url), {
      type: "module",
    });
    const settle = (finish: () => void): void => {
      worker.terminate();
      signal?.removeEventListener("abort", onAbort);
      finish();
    };
    const onAbort = (): void => settle(() => reject(signal?.reason));
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.addEventListener("message", (event: MessageEvent<CopcSubsetWorkerResponse>) => {
      const reply = event.data;
      if (reply.type === "progress") onProgress?.(reply.done, reply.total);
      else if (reply.type === "done") settle(() => resolve(reply.subset));
      else {
        const { problem, message } = reply;
        settle(() => reject(problem ? new CopcSubsetError(problem, message) : new Error(message)));
      }
    });
    // Also where running out of memory while compressing ends up.
    worker.addEventListener("error", (event) =>
      settle(() => reject(new Error(event.message || "Reading the point cloud failed."))),
    );
    worker.postMessage(request);
  });
}
