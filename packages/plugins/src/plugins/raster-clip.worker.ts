/// <reference lib="webworker" />
/** Clips and merges remote GeoTIFFs off the main thread. The caller ends the worker on the reply, or to cancel. */
import { type BlockedSourceOptions, fromUrl, type RemoteSourceOptions } from "geotiff";
import type { ClipArea } from "./copc-clip";
import {
  clipRasters,
  type RasterClip,
  RasterClipError,
  type RasterClipProblem,
} from "./raster-clip";
import type { WorkerReply } from "./worker-job";

const worker = self as unknown as DedicatedWorkerGlobalScope;

export interface RasterClipRequest {
  /** One file, or several to merge. */
  urls: string[];
  area: ClipArea;
  /** The most bytes the file may take. */
  maxBytes?: number;
}

/** Read this much at a time. */
const BLOCKS: BlockedSourceOptions = { blockSize: 256 * 1024 };
/** Such blocks kept, over all files: rows of a wide file share some. */
const CACHED_BLOCKS = 256;

worker.addEventListener("message", async (event: MessageEvent<RasterClipRequest>) => {
  const { urls, area, maxBytes } = event.data;
  const post = (
    message: WorkerReply<RasterClip, RasterClipProblem>,
    transfer: Transferable[] = [],
  ): void => worker.postMessage(message, transfer);
  try {
    const blocks = { ...BLOCKS, cacheSize: Math.max(16, Math.floor(CACHED_BLOCKS / urls.length)) };
    const tiffs = await Promise.all(urls.map((url) => fromUrl(url, blocks as RemoteSourceOptions)));
    const result = await clipRasters(tiffs, area, {
      maxBytes,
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
