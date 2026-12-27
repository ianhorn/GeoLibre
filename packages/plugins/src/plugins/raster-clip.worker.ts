/// <reference lib="webworker" />
/** Clips one remote GeoTIFF off the main thread. The caller ends the worker on the reply, or to cancel. */
import { type BlockedSourceOptions, fromUrl, type RemoteSourceOptions } from "geotiff";
import type { ClipArea } from "./copc-clip";
import {
  clipRaster,
  type RasterClip,
  RasterClipError,
  type RasterClipProblem,
} from "./raster-clip";
import type { WorkerReply } from "./worker-job";

const worker = self as unknown as DedicatedWorkerGlobalScope;

export interface RasterClipRequest {
  url: string;
  area: ClipArea;
}

/** Read this much at a time, and keep this many such blocks: rows of a wide file share some. */
const BLOCKS: BlockedSourceOptions = { blockSize: 256 * 1024, cacheSize: 256 };

worker.addEventListener("message", async (event: MessageEvent<RasterClipRequest>) => {
  const { url, area } = event.data;
  const post = (
    message: WorkerReply<RasterClip, RasterClipProblem>,
    transfer: Transferable[] = [],
  ): void => worker.postMessage(message, transfer);
  try {
    const result = await clipRaster(await fromUrl(url, BLOCKS as RemoteSourceOptions), area, {
      onProgress: (done, total) => post({ type: "progress", done, total }),
    });
    post(
      { type: "done", result },
      result.kind === "part" ? [result.data.buffer as ArrayBuffer] : [],
    );
  } catch (error) {
    post({
      type: "failed",
      message: error instanceof Error ? error.message : String(error),
      ...(error instanceof RasterClipError ? { problem: error.problem } : {}),
    });
  }
});
