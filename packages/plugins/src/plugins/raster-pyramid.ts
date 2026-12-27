/**
 * Turns rows of pixels, given from the top down, into the deflated tiles of an image and of its
 * overviews: copies at a half, a quarter and so on, which a viewer reads when zoomed out. Only one
 * row of tiles of each size is held uncompressed.
 */
import {
  deflate,
  predict,
  predictorOf,
  sampleFormat,
  type Samples,
  TILE,
  type TiffPage,
} from "./tiled-tiff";

export type SamplesType = new (length: number) => Samples;

export interface PyramidOptions {
  samples: number;
  type: SamplesType;
  /** What a pixel with no value holds. */
  fill: number;
  /** Average pixels into an overview, or, for codes such as land cover classes, pick one. */
  average: boolean;
  /** Also make a mask of the pixels that have a value. */
  mask: boolean;
}

const NEW_SUBFILE_TYPE = 254;
const REDUCED = 1;
const MASK = 4;

/** An image, and through `next` the overview half its size. */
export class RasterPyramid {
  private readonly pixels: Samples;
  private readonly valid: Uint8Array;
  private readonly next?: RasterPyramid;
  private readonly tiles: Uint8Array[] = [];
  private readonly maskTiles: Uint8Array[] = [];
  /** Rows waiting to make up a row of tiles, and rows taken in all. */
  private waiting = 0;
  private taken = 0;
  private bytes = 0;
  /** Whether any pixel has no value. */
  private hasGaps = false;

  constructor(
    readonly width: number,
    readonly height: number,
    private readonly options: PyramidOptions,
    private readonly depth = 0,
  ) {
    this.pixels = new options.type(width * TILE * options.samples);
    this.valid = new Uint8Array(width * TILE);
    if (Math.max(width, height) > TILE) {
      this.next = new RasterPyramid(
        Math.ceil(width / 2),
        Math.ceil(height / 2),
        options,
        depth + 1,
      );
    }
  }

  /** Compressed bytes so far, overviews included. */
  get size(): number {
    return this.bytes + (this.next?.size ?? 0);
  }

  /**
   * Takes the next rows.
   *
   * @param pixels - Interleaved samples, `width` pixels to a row.
   * @param valid - For each pixel, whether it has a value.
   */
  async push(pixels: Samples, valid: Uint8Array): Promise<void> {
    const { samples } = this.options;
    const rows = valid.length / this.width;
    for (let row = 0; row < rows;) {
      const count = Math.min(rows - row, TILE - this.waiting);
      const from = row * this.width;
      const to = this.waiting * this.width;
      const length = count * this.width;
      this.pixels.set(pixels.subarray(from * samples, (from + length) * samples), to * samples);
      this.valid.set(valid.subarray(from, from + length), to);
      row += count;
      this.waiting += count;
      this.taken += count;
      if (this.waiting === TILE || this.taken === this.height) await this.flush();
    }
  }

  /** The image, its mask if it has gaps to mark, then the same of each overview. */
  pages(tags: TiffPage["tags"]): TiffPage[] {
    const { type, samples, mask } = this.options;
    const one = new type(1);
    const { width, height } = this;
    const kind = (flags: number): TiffPage["tags"] =>
      flags ? [{ code: NEW_SUBFILE_TYPE, type: "long", values: [flags] }] : [];
    const reduced = this.depth ? REDUCED : 0;
    const pages: TiffPage[] = [
      {
        width,
        height,
        samples,
        bits: one.BYTES_PER_ELEMENT * 8,
        format: sampleFormat(one),
        predictor: predictorOf(one),
        tiles: this.tiles,
        tags: [...kind(reduced), ...tags],
      },
    ];
    if (mask && this.hasGaps) {
      pages.push({
        width,
        height,
        samples: 1,
        bits: 1,
        format: 1,
        predictor: 1,
        tiles: this.maskTiles,
        tags: [...kind(reduced | MASK), { code: 262, type: "short", values: [4] }],
      });
    }
    return pages;
  }

  /** Every page of the file, given the tags of the image and those its overviews share. */
  allPages(tags: TiffPage["tags"], shared: TiffPage["tags"]): TiffPage[] {
    const pages = this.pages(tags);
    for (let level = this.next; level; level = level.next) pages.push(...level.pages(shared));
    return pages;
  }

  /** Packs the waiting rows as tiles, and hands them on at half the size. */
  private async flush(): Promise<void> {
    const { samples, type, fill, mask } = this.options;
    const rows = this.waiting;
    const jobs: Promise<Uint8Array>[] = [];
    const maskJobs: Promise<Uint8Array>[] = [];
    for (let left = 0; left < this.width; left += TILE) {
      const across = Math.min(TILE, this.width - left);
      const tile = new type(TILE * TILE * samples).fill(fill) as Samples;
      const bits = new Uint8Array((TILE * TILE) / 8);
      for (let row = 0; row < rows; row++) {
        const from = row * this.width + left;
        tile.set(
          this.pixels.subarray(from * samples, (from + across) * samples),
          row * TILE * samples,
        );
        for (let column = 0; column < across; column++) {
          if (this.valid[from + column]) {
            bits[(row * TILE + column) >> 3] |= 128 >> (column & 7);
          } else this.hasGaps = true;
        }
      }
      jobs.push(deflate(predict(tile, samples)));
      if (mask) maskJobs.push(deflate(bits));
    }
    const [tiles, maskTiles] = await Promise.all([Promise.all(jobs), Promise.all(maskJobs)]);
    this.tiles.push(...tiles);
    this.maskTiles.push(...maskTiles);
    for (const tile of [...tiles, ...maskTiles]) this.bytes += tile.length;
    if (this.next) {
      const half = this.halve(rows);
      await this.next.push(half.pixels, half.valid);
    }
    this.waiting = 0;
  }

  /** The waiting rows at half the size: each pixel stands for up to four, those with a value. */
  private halve(rows: number): { pixels: Samples; valid: Uint8Array } {
    const { samples, type, fill, average } = this.options;
    const width = Math.ceil(this.width / 2);
    const height = Math.ceil(rows / 2);
    const pixels = new type(width * height * samples).fill(fill) as Samples;
    const valid = new Uint8Array(width * height);
    const whole = sampleFormat(pixels) !== 3;
    const found = [0, 0, 0, 0];
    for (let row = 0; row < height; row++) {
      for (let column = 0; column < width; column++) {
        let count = 0;
        for (let y = row * 2; y < Math.min(rows, row * 2 + 2); y++) {
          for (let x = column * 2; x < Math.min(this.width, column * 2 + 2); x++) {
            if (this.valid[y * this.width + x]) found[count++] = y * this.width + x;
          }
        }
        if (!count) continue;
        const to = row * width + column;
        valid[to] = 1;
        for (let i = 0; i < samples; i++) {
          let value = this.pixels[found[0] * samples + i];
          if (average && count > 1) {
            for (let k = 1; k < count; k++) value += this.pixels[found[k] * samples + i];
            value /= count;
            if (whole) value = Math.round(value);
          }
          pixels[to * samples + i] = value;
        }
      }
    }
    return { pixels, valid };
  }
}
