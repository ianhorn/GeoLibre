/** Runs `copc-subset.worker.ts` from the main thread. */
import { type CopcSubset, CopcSubsetError, type CopcSubsetProblem } from "./copc-subset";
import type { CopcSubsetWorkerRequest } from "./copc-subset.worker";
import { runWorkerJob, type WorkerJobOptions } from "./worker-job";

/**
 * Makes a LAZ file of the wanted points of a remote COPC file.
 *
 * @param request - The file's address, the filter and the clip area.
 * @param options - Progress in bytes, and a signal that ends the work at once.
 * @returns The file and what was kept.
 */
export function runCopcSubset(
  request: CopcSubsetWorkerRequest,
  options?: WorkerJobOptions,
): Promise<CopcSubset> {
  return runWorkerJob<CopcSubset, CopcSubsetProblem>(
    () => new Worker(new URL("./copc-subset.worker.ts", import.meta.url), { type: "module" }),
    request,
    (problem, message) => new CopcSubsetError(problem, message),
    options,
  );
}
