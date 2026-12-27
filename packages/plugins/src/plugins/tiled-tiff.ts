/**
 * Writes a tiled, deflated GeoTIFF of any pixel type, a tile at a time, so a large raster is only
 * ever held compressed. (`satellite-embeddings-geotiff.ts` writes uncompressed int8 and float32.)
 */

export type Samples =
  | Uint8Array
  | Int8Array
  | Uint16Array
  | Int16Array
  | Uint32Array
  | Int32Array
  | Float32Array
  | Float64Array;

/** Pixels along a tile's side. */
export const TILE = 512;

const ASCII = 2;
const SHORT = 3;
const LONG = 4;
const DOUBLE = 12;
const TYPE_SIZE: Record<number, number> = { [ASCII]: 1, [SHORT]: 2, [LONG]: 4, [DOUBLE]: 8 };

/** A TIFF tag: text, or numbers of one type. */
export type TiffTag =
  | { code: number; text: string }
  | { code: number; type: "short" | "long" | "double"; values: ArrayLike<number> };

/** One image of the file. */
export interface TiffPage {
  width: number;
  height: number;
  samples: number;
  bits: number;
  /** TIFF's SampleFormat: 1 unsigned, 2 signed, 3 floating point. */
  format: number;
  predictor: number;
  /** Every other tag. */
  tags: readonly TiffTag[];
  /** The deflated tiles, by row. */
  tiles: readonly Uint8Array[];
}

/** TIFF's SampleFormat of an array. */
export function sampleFormat(samples: Samples): number {
  if (samples instanceof Float32Array || samples instanceof Float64Array) return 3;
  const signed =
    samples instanceof Int8Array || samples instanceof Int16Array || samples instanceof Int32Array;
  return signed ? 2 : 1;
}

/** The TIFF predictor {@link predict} applies: differences, or byte planes for floating point. */
export const predictorOf = (samples: Samples): number => (sampleFormat(samples) === 3 ? 3 : 2);

/**
 * Readies a tile for deflate, which then packs it far smaller: each sample becomes its difference
 * from the one a pixel before. May change `tile`.
 *
 * @param tile - Interleaved samples, {@link TILE} pixels to a row.
 * @param samples - Samples to a pixel.
 */
export function predict(tile: Samples, samples: number): Uint8Array {
  const perRow = TILE * samples;
  const bytes = new Uint8Array(tile.buffer, tile.byteOffset, tile.byteLength);
  if (sampleFormat(tile) !== 3) {
    for (let row = 0; row < tile.length; row += perRow) {
      for (let i = row + perRow - 1; i >= row + samples; i--) tile[i] -= tile[i - samples];
    }
    return bytes;
  }
  // TIFF's floating point predictor: all the high bytes of a row, then the next ones down.
  const size = tile.BYTES_PER_ELEMENT;
  const out = new Uint8Array(bytes.length);
  for (let row = 0; row < bytes.length; row += perRow * size) {
    for (let i = 0; i < perRow; i++) {
      for (let byte = 0; byte < size; byte++) {
        out[row + byte * perRow + i] = bytes[row + i * size + (size - 1 - byte)];
      }
    }
    for (let i = row + perRow * size - 1; i >= row + samples; i--) out[i] -= out[i - samples];
  }
  return out;
}

/** Deflates bytes as TIFF's compression 8 has them. */
export async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

interface Entry {
  code: number;
  type: number;
  count: number;
  write: (view: DataView, at: number) => void;
}

function entryOf(tag: TiffTag): Entry {
  if ("text" in tag) {
    const text = new TextEncoder().encode(`${tag.text}\0`);
    return {
      code: tag.code,
      type: ASCII,
      count: text.length,
      write: (view, at) => new Uint8Array(view.buffer).set(text, at),
    };
  }
  const type = { short: SHORT, long: LONG, double: DOUBLE }[tag.type];
  const { values } = tag;
  return {
    code: tag.code,
    type,
    count: values.length,
    write: (view, at) => {
      for (let i = 0; i < values.length; i++) {
        const to = at + i * TYPE_SIZE[type];
        if (type === SHORT) view.setUint16(to, values[i], true);
        else if (type === LONG) view.setUint32(to, values[i], true);
        else view.setFloat64(to, values[i], true);
      }
    },
  };
}

const short = (code: number, ...values: number[]): TiffTag => ({ code, type: "short", values });
const long = (code: number, values: ArrayLike<number>): TiffTag => ({ code, type: "long", values });

/** Puts the pages together as one file, directories first. */
export function tiffFile(pages: readonly TiffPage[]): Uint8Array {
  const directories = pages.map((page) => {
    const perPixel = Array.from({ length: page.samples }, () => 0);
    const offsets = new Uint32Array(page.tiles.length);
    const tags = [
      long(256, [page.width]),
      long(257, [page.height]),
      short(258, ...perPixel.map(() => page.bits)),
      short(259, 8),
      short(277, page.samples),
      short(284, 1),
      short(317, page.predictor),
      short(322, TILE),
      short(323, TILE),
      long(324, offsets),
      long(
        325,
        page.tiles.map((tile) => tile.length),
      ),
      short(339, ...perPixel.map(() => page.format)),
      ...page.tags,
    ];
    const entries = tags.map(entryOf).sort((a, b) => a.code - b.code);
    return { page, offsets, entries };
  });
  const sizeOf = ({ type, count }: Entry): number => TYPE_SIZE[type] * count;
  /** Values over four bytes go after their directory, at even addresses. */
  const outside = (entry: Entry): number => {
    const size = sizeOf(entry);
    return size > 4 ? size + (size % 2) : 0;
  };
  const headerSize = directories.reduce(
    (sum, { entries }) =>
      sum + 6 + entries.length * 12 + entries.reduce((all, entry) => all + outside(entry), 0),
    8,
  );
  let at = headerSize;
  for (const { page, offsets } of directories) {
    page.tiles.forEach((tile, i) => {
      offsets[i] = at;
      at += tile.length;
    });
  }
  const file = new Uint8Array(at);
  const view = new DataView(file.buffer);
  view.setUint16(0, 0x4949, true);
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true);
  let directoryAt = 8;
  directories.forEach(({ page, offsets, entries }, index) => {
    view.setUint16(directoryAt, entries.length, true);
    let valueAt = directoryAt + 6 + entries.length * 12;
    entries.forEach((entry, i) => {
      const to = directoryAt + 2 + i * 12;
      view.setUint16(to, entry.code, true);
      view.setUint16(to + 2, entry.type, true);
      view.setUint32(to + 4, entry.count, true);
      if (outside(entry)) {
        view.setUint32(to + 8, valueAt, true);
        entry.write(view, valueAt);
        valueAt += outside(entry);
      } else {
        entry.write(view, to + 8);
      }
    });
    const last = index === directories.length - 1;
    view.setUint32(directoryAt + 2 + entries.length * 12, last ? 0 : valueAt, true);
    directoryAt = valueAt;
    page.tiles.forEach((tile, i) => file.set(tile, offsets[i]));
  });
  return file;
}
