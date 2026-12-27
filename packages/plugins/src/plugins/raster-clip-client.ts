/** Runs `raster-clip.worker.ts` from the main thread. */
import { type RasterClip, RasterClipError, type RasterClipProblem } from "./raster-clip";
import type { RasterClipRequest } from "./raster-clip.worker";
import { runWorkerJob, type WorkerJobOptions } from "./worker-job";

/** Clips remote GeoTIFFs to an area, as one file. */
export function runRasterClip(
  request: RasterClipRequest,
  options?: WorkerJobOptions,
): Promise<RasterClip> {
  return runWorkerJob<RasterClip, RasterClipProblem>(
    () => new Worker(new URL("./raster-clip.worker.ts", import.meta.url), { type: "module" }),
    request,
    (problem, message) => new RasterClipError(problem, message),
    options,
  );
}
