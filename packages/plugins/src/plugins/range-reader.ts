/** Reading byte ranges of a remote file, for a format that is read in pieces. */

/** Tries before a range is given up on. */
const ATTEMPTS = 3;

/** Waits between tries, doubling each time. */
const RETRY_MS = 500;

/** A server that answers with the whole file, or refuses: trying again would not help. */
class RangeRefusedError extends Error {}

/**
 * A reader of byte ranges of `url`.
 *
 * @param url - An HTTP(S) address whose server allows range requests from this page.
 * @param fetcher - Replaces `fetch` (tests).
 * @param retryMs - First wait before trying again (tests).
 * @returns A function reading bytes `begin` up to but not including `end`; fewer at the file's end.
 */
export function rangeReader(
  url: string,
  fetcher: typeof fetch = fetch,
  retryMs = RETRY_MS,
): (begin: number, end: number) => Promise<Uint8Array> {
  const attempt = async (begin: number, end: number): Promise<Uint8Array> => {
    const response = await fetcher(url, { headers: { Range: `bytes=${begin}-${end - 1}` } });
    if (response.status !== 206) {
      // Without this a server that ignores ranges would send the whole file each time.
      await response.body?.cancel().catch(() => undefined);
      const message = response.ok
        ? "The server does not support reading part of a file."
        : `HTTP ${response.status}`;
      if (response.ok || (response.status < 500 && response.status !== 429)) {
        throw new RangeRefusedError(message);
      }
      throw new Error(message);
    }
    return new Uint8Array(await response.arrayBuffer());
  };
  return async (begin, end) => {
    for (let tries = 1; ; tries++) {
      try {
        return await attempt(begin, end);
      } catch (error) {
        if (error instanceof RangeRefusedError || tries >= ATTEMPTS) throw error;
        await new Promise((resolve) => setTimeout(resolve, retryMs * 2 ** (tries - 1)));
      }
    }
  };
}
