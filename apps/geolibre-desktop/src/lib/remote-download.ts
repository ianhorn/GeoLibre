/**
 * Plugin-facing large-file downloads through the desktop app's native
 * `download_remote_file` command (`src-tauri/src/remote_download.rs`): no
 * CORS, no size cap, streamed to disk. A "save" download goes where the user
 * picks in a native dialog; a "memory" download is parked in the app cache and
 * read back once with `take_cached_download`, which deletes it.
 */

import type { Channel, invoke as nativeInvoke } from "@tauri-apps/api/core";
import type {
  GeoLibreRemoteDownloadOptions,
  GeoLibreRemoteDownloadResult,
  GeoLibreWriteFileResult,
} from "@geolibre/plugins";

/** Progress the native command reports while it streams. */
export interface RemoteDownloadProgress {
  received: number;
  total: number | null;
}

interface NativeRemoteDownloadResult {
  path: string | null;
  size: number;
}

/**
 * Build the app API's `downloadRemoteFile`.
 *
 * @param invoke - Tauri's `invoke`.
 * @param createChannel - Creates the progress channel.
 * @returns The download function.
 */
export function createRemoteDownload(
  invoke: typeof nativeInvoke,
  createChannel: () => Pick<Channel<RemoteDownloadProgress>, "onmessage">,
): (
  url: string,
  options: GeoLibreRemoteDownloadOptions,
) => Promise<GeoLibreRemoteDownloadResult | null> {
  return async (url, options) => {
    const { signal } = options;
    signal?.throwIfAborted();
    // Plugins may be plain JavaScript, so check what the type promises.
    if (options.target === "folder" && !options.folderId) {
      throw new TypeError("A folder download needs the folderId from pickDownloadFolder.");
    }
    const requestId = crypto.randomUUID();
    const progress = createChannel();
    // Rust registers the download (and so can cancel it) just before its first
    // progress message; an abort that lands earlier is replayed then.
    let registered = false;
    const cancel = () => {
      void invoke("cancel_remote_download", { requestId }).catch((error: unknown) => {
        console.error("[GeoLibre] Failed to cancel a native download", error);
      });
    };
    let rejectOnAbort: ((reason: unknown) => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      rejectOnAbort = reject;
    });
    // Rejected without a handler when the download finishes first; keep that quiet.
    aborted.catch(() => undefined);
    const onAbort = () => {
      if (registered) cancel();
      // Settle now even while the save dialog is still open (Rust cannot be
      // reached until it registers); the cancel is replayed on registration.
      rejectOnAbort?.(signal?.reason);
    };
    progress.onmessage = (message) => {
      if (!registered) {
        registered = true;
        if (signal?.aborted) cancel();
      }
      options.onProgress?.(message.received, message.total ?? null);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let result: NativeRemoteDownloadResult | null;
    try {
      result = await Promise.race([
        invoke<NativeRemoteDownloadResult | null>("download_remote_file", {
          request: {
            url,
            headers: Object.entries(options.headers ?? {}),
            fileName: options.fileName,
            save: options.target === "save",
            ...(options.target === "folder" ? { folderId: options.folderId } : {}),
          },
          requestId,
          progress,
        }),
        aborted,
      ]);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw error instanceof Error ? error : new Error(String(error));
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    if (!result) return null;
    if (options.target !== "memory") return { path: result.path, size: result.size, data: null };
    const data = await invoke<ArrayBuffer>("take_cached_download", { requestId });
    return { path: null, size: result.size, data };
  };
}

/**
 * Maximum payload size supported by writeFileToFolder (384 MiB). The whole file is in memory here;
 * a filtered LiDAR tile can reach a few hundred MB.
 */
export const MAX_WRITE_FILE_BYTES = 384 * 1024 * 1024;

/**
 * The most sent to the native side at once. The webview takes many times the size of a request in
 * memory to send it, so one of a few hundred MB can use up a computer's memory.
 */
export const WRITE_PIECE_BYTES = 16 * 1024 * 1024;

/** Refuses a payload over the limit, before anything copies it. */
function checkWriteSize(size: number): void {
  if (size > MAX_WRITE_FILE_BYTES) {
    throw new RangeError(
      `writeFileToFolder data exceeds the 384 MiB limit (received ${size} bytes).`,
    );
  }
}

/**
 * Normalize arbitrary file data (string, Blob, ArrayBuffer, ArrayBufferView) into
 * the bytes sent to the native command. They go as a raw request body: as a JSON
 * number array they cost the main thread ~80 ms per MB, and the text is 3.6x larger.
 */
export async function normalizeBinaryData(
  data: string | Uint8Array | ArrayBuffer | Blob,
): Promise<Uint8Array> {
  let bytes: Uint8Array;
  if (typeof data === "string") {
    checkWriteSize(data.length); // UTF-8 is never shorter, so the text need not be encoded first
    bytes = new TextEncoder().encode(data);
  } else if (data instanceof Blob) {
    checkWriteSize(data.size);
    bytes = new Uint8Array(await data.arrayBuffer());
  } else if (data instanceof ArrayBuffer) {
    checkWriteSize(data.byteLength);
    bytes = new Uint8Array(data.slice(0)); // a copy: the caller may reuse its buffer
  } else if (ArrayBuffer.isView(data)) {
    checkWriteSize(data.byteLength);
    bytes = new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  } else {
    throw new TypeError(
      "Unsupported data type for writeFileToFolder; expected string, Blob, ArrayBuffer, or ArrayBufferView.",
    );
  }
  checkWriteSize(bytes.byteLength);
  return bytes;
}

/**
 * Build the app API's `writeFileToFolder`.
 *
 * @param invoke - Tauri's `invoke`.
 * @returns The write function.
 */
export function createWriteFileToFolder(
  invoke: typeof nativeInvoke,
): (
  folderId: string,
  fileName: string,
  data: string | Uint8Array | ArrayBuffer | Blob,
  options?: { subfolder?: string; keepExisting?: boolean },
) => Promise<GeoLibreWriteFileResult> {
  return async (folderId, fileName, data, options) => {
    if (!folderId || typeof folderId !== "string") {
      throw new TypeError("writeFileToFolder requires a valid folderId from pickDownloadFolder.");
    }
    if (!fileName || typeof fileName !== "string") {
      throw new TypeError("writeFileToFolder requires a non-empty fileName.");
    }
    if (options?.subfolder !== undefined && typeof options.subfolder !== "string") {
      throw new TypeError("writeFileToFolder subfolder must be a string.");
    }
    const bytes = await normalizeBinaryData(data);
    // Raw body, so the names travel as headers; percent-encoded, as headers carry only ASCII.
    const headers = {
      "x-folder-id": encodeURIComponent(folderId),
      "x-file-name": encodeURIComponent(fileName),
      ...(typeof options?.subfolder === "string"
        ? { "x-subfolder": encodeURIComponent(options.subfolder) }
        : {}),
      ...(options?.keepExisting ? { "x-keep-existing": "1" } : {}),
    };
    const send = (body: Uint8Array, more: Record<string, string> = {}) =>
      invoke<GeoLibreWriteFileResult>("write_file_to_folder", body, {
        headers: { ...headers, ...more },
      });
    if (bytes.length <= WRITE_PIECE_BYTES) return send(bytes);
    // The native side keeps the pieces aside until the last, and drops them all if one fails.
    const id = crypto.randomUUID();
    for (let offset = 0; ; offset += WRITE_PIECE_BYTES) {
      const last = offset + WRITE_PIECE_BYTES >= bytes.length;
      const result = await send(bytes.subarray(offset, offset + WRITE_PIECE_BYTES), {
        "x-piece-id": id,
        "x-piece-offset": String(offset),
        ...(last ? { "x-piece-last": "1" } : {}),
      });
      if (last) return result;
    }
  };
}
