/// <reference lib="webworker" />
/**
 * Makes one subset of a COPC file off the main thread: decoding and compressing tens of millions
 * of points would otherwise freeze the window. The caller ends the worker on the reply, or to cancel.
 */
import * as copc from "copc";
import { createLazPerf } from "laz-perf";
import lazPerfWasm from "laz-perf/lib/web/laz-perf.wasm?url";
import {
  type CopcSubset,
  CopcSubsetError,
  type CopcSubsetProblem,
  type CopcSubsetRequest,
  subsetCopc,
} from "./copc-subset";
import initEncoder, * as encoder from "./point-cloud-annotation/laz-encoder/laz_encoder.js";
import encoderWasm from "./point-cloud-annotation/laz-encoder/laz_encoder_bg.wasm?url";
import { rangeReader } from "./range-reader";

const worker = self as unknown as DedicatedWorkerGlobalScope;

/** What the worker is asked for. */
export interface CopcSubsetWorkerRequest extends CopcSubsetRequest {
  url: string;
}

/** What it posts back: any number of progress messages, then one result. */
export type CopcSubsetWorkerResponse =
  | { type: "progress"; done: number; total: number }
  | { type: "done"; subset: CopcSubset }
  | { type: "failed"; message: string; problem?: CopcSubsetProblem };

/** Milliseconds between progress messages. */
const PROGRESS_MS = 100;

worker.addEventListener("message", async (event: MessageEvent<CopcSubsetWorkerRequest>) => {
  const { url, filter, clip } = event.data;
  const post = (message: CopcSubsetWorkerResponse, transfer: Transferable[] = []): void =>
    worker.postMessage(message, transfer);
  try {
    const [lazPerf] = await Promise.all([
      createLazPerf({ locateFile: () => lazPerfWasm }),
      initEncoder({ module_or_path: encoderWasm }),
    ]);
    let posted = 0;
    const subset = await subsetCopc(
      { filter, clip },
      {
        read: rangeReader(url),
        copc,
        lazPerf,
        encoder,
        onProgress: (done, total) => {
          const now = performance.now();
          if (done < total && now - posted < PROGRESS_MS) return;
          posted = now;
          post({ type: "progress", done, total });
        },
      },
    );
    post({ type: "done", subset }, subset.data ? [subset.data.buffer as ArrayBuffer] : []);
  } catch (error) {
    post({
      type: "failed",
      message: error instanceof Error ? error.message : String(error),
      ...(error instanceof CopcSubsetError ? { problem: error.problem } : {}),
    });
  }
});
