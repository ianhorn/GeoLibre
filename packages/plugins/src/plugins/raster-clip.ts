/**
 * The part of a remote GeoTIFF inside an area, as a GeoTIFF of its own.
 *
 * Only the blocks the area overlaps are fetched. Pixels keep their type, values and position: there
 * is no resampling. The area is projected into the file's pixels, and a pixel is inside when its
 * center is. Pixels outside, in the corners a rectangle of pixels has to include, become no-data
 * where the file has a no-data value, transparent where it has an alpha band, and otherwise are
 * marked by a mask in the file, as GDAL does.
 */
import type { GeoTIFF, GeoTIFFImage } from "geotiff";
import proj4 from "proj4";
import { type ClipArea, projectClip, type ProjectedClip } from "./copc-clip";
import { geoKeysProjection } from "./geokeys-projection";
import {
  deflate,
  predict,
  predictorOf,
  sampleFormat,
  type Samples,
  TILE,
  type TiffTag,
  tiffFile,
} from "./tiled-tiff";

/** Most compressed bytes one result may hold: they are in memory until saved. */
export const MAX_CLIP_BYTES = 1024 ** 3;
/** Pixels are read a band of tile rows at a time, about this many bytes of them. */
const READ_BYTES = 32 * 1024 * 1024;

/** Why a raster could not be clipped, for the panel to put in the user's language. */
export type RasterClipProblem = "no-crs" | "too-large" | "unsupported";

export class RasterClipError extends Error {
  constructor(
    readonly problem: RasterClipProblem,
    message: string,
  ) {
    super(message);
    this.name = "RasterClipError";
  }
}

export type RasterClip =
  /** The area holds none of the file. */
  | { kind: "empty" }
  /** The area holds all of the file, so the file itself is the answer. */
  | { kind: "whole" }
  | { kind: "part"; data: Uint8Array };

export interface RasterClipOptions {
  /** Pixel bytes handled so far, and how many there are to handle. */
  onProgress?: (done: number, total: number) => void;
  /** Overrides {@link MAX_CLIP_BYTES} (tests). */
  maxBytes?: number;
}

/** From a pixel's column and row to the file's coordinates: `[a, b, c, d, e, f]`, `x = a*col + b*row + c`. */
type Affine = [number, number, number, number, number, number];

/** The placement tags of the file, and those of a part of it starting at a column and row. */
interface Placement {
  affine: Affine;
  tagsFrom: (column: number, row: number) => TiffTag[];
}

/** A tag's value, loading it if the reader put that off; undefined when the file has none. */
async function tagOf(image: GeoTIFFImage, code: number): Promise<unknown> {
  const directory = image.getFileDirectory();
  return directory.hasTag(code) ? await directory.loadValue(code) : undefined;
}

async function placementOf(image: GeoTIFFImage): Promise<Placement> {
  const scale = (await tagOf(image, 33550)) as ArrayLike<number> | undefined;
  const tie = (await tagOf(image, 33922)) as ArrayLike<number> | undefined;
  if (scale && tie && scale[0] && scale[1]) {
    const x = tie[3] - tie[0] * scale[0];
    const y = tie[4] + tie[1] * scale[1];
    return {
      affine: [scale[0], 0, x, 0, -scale[1], y],
      tagsFrom: (column, row) => [
        { code: 33550, type: "double", values: scale },
        {
          code: 33922,
          type: "double",
          values: [0, 0, tie[2], x + column * scale[0], y - row * scale[1], tie[5]],
        },
      ],
    };
  }
  const matrix = (await tagOf(image, 34264)) as ArrayLike<number> | undefined;
  if (matrix && matrix[0] * matrix[5] - matrix[1] * matrix[4] !== 0) {
    const [a, b, c, d, e, f] = [matrix[0], matrix[1], matrix[3], matrix[4], matrix[5], matrix[7]];
    return {
      affine: [a, b, c, d, e, f],
      tagsFrom: (column, row) => {
        const values = Array.from(matrix);
        values[3] = a * column + b * row + c;
        values[7] = d * column + e * row + f;
        return [{ code: 34264, type: "double", values }];
      },
    };
  }
  throw new RasterClipError("no-crs", "The file does not say where its pixels are.");
}

/** The area in the file's pixels: x is the column and y the row, counted from the outer corner. */
async function clipInPixels(
  image: GeoTIFFImage,
  affine: Affine,
  area: ClipArea,
): Promise<ProjectedClip> {
  const geoKeys = (image.getGeoKeys() ?? undefined) as Record<string, unknown> | undefined;
  const definition = await geoKeysProjection(geoKeys);
  if (!definition) {
    throw new RasterClipError("no-crs", "The file has no coordinate system that can be read.");
  }
  // Where the file places pixels by their centers, the corner is half a pixel before.
  const half = Number(geoKeys?.GTRasterTypeGeoKey) === 2 ? 0.5 : 0;
  const [a, b, c, d, e, f] = affine;
  const determinant = a * e - b * d;
  const converter = proj4("EPSG:4326", definition);
  return projectClip(area, (position) => {
    const [x, y] = converter.forward(position) as [number, number];
    return [
      (e * (x - c) - b * (y - f)) / determinant + half,
      (a * (y - f) - d * (x - c)) / determinant + half,
    ];
  });
}

/** The first full image, and the mask of its valid pixels if it has one. */
async function pagesOf(tiff: GeoTIFF): Promise<{ image: GeoTIFFImage; mask?: GeoTIFFImage }> {
  let image: GeoTIFFImage | undefined;
  const count = await tiff.getImageCount();
  for (let i = 0; i < count; i++) {
    const page = await tiff.getImage(i);
    const isMask = (Number((await tagOf(page, 254)) ?? 0) & 4) !== 0;
    if (!image) {
      if (!isMask) image = page;
    } else if (
      isMask &&
      page.getWidth() === image.getWidth() &&
      page.getHeight() === image.getHeight()
    ) {
      return { image, mask: page };
    }
  }
  if (!image) throw new RasterClipError("unsupported", "The file has no image.");
  return { image };
}

/** The tags that say what the pixels mean, which a part of the file shares with the whole. */
async function meaningTags(image: GeoTIFFImage, photometric: number): Promise<TiffTag[]> {
  const tags: TiffTag[] = [{ code: 262, type: "short", values: [photometric] }];
  const extra = (await tagOf(image, 338)) as ArrayLike<number> | number | undefined;
  if (extra !== undefined) {
    tags.push({ code: 338, type: "short", values: typeof extra === "number" ? [extra] : extra });
  }
  if (photometric === 3) {
    const colors = (await tagOf(image, 320)) as ArrayLike<number>;
    const entries = colors.length / 3;
    // Narrower pixels are widened to a byte, and a color table has an entry for every value.
    const size = Math.max(entries, 256);
    const values = new Uint16Array(size * 3);
    for (let channel = 0; channel < 3; channel++) {
      for (let i = 0; i < entries; i++) values[channel * size + i] = colors[channel * entries + i];
    }
    tags.push({ code: 320, type: "short", values });
  }
  const keys = (await tagOf(image, 34735)) as ArrayLike<number> | undefined;
  if (keys) tags.push({ code: 34735, type: "short", values: keys });
  const numbers = (await tagOf(image, 34736)) as ArrayLike<number> | undefined;
  if (numbers) tags.push({ code: 34736, type: "double", values: numbers });
  for (const code of [34737, 42112, 42113]) {
    const text = await tagOf(image, code);
    if (typeof text !== "string") continue;
    // The statistics GDAL notes are of the whole file.
    const kept =
      code === 42112
        ? text.replace(/\s*<Item\b[^>]*\bname="STATISTICS_[^>]*>[^<]*<\/Item>/g, "")
        : text;
    tags.push({ code, text: kept.replace(/\0+$/, "") });
  }
  return tags;
}

/** JPEG's own colors as red, green and blue, in place. */
function yCbCrToRgb(pixels: Uint8Array): void {
  const byte = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));
  for (let i = 0; i < pixels.length; i += 3) {
    const y = pixels[i];
    const cb = pixels[i + 1] - 128;
    const cr = pixels[i + 2] - 128;
    pixels[i] = byte(y + 1.402 * cr);
    pixels[i + 1] = byte(y - 0.344136 * cb - 0.714136 * cr);
    pixels[i + 2] = byte(y + 1.772 * cb);
  }
}

/** The no-data value as the pixels can hold it, or null. */
function usableNoData(image: GeoTIFFImage, pixels: Samples): number | null {
  const value = image.getGDALNoData();
  if (value === null || value === undefined) return null;
  const one = pixels.slice(0, 1);
  one[0] = value;
  const held = one[0];
  if (Number.isNaN(value)) return Number.isNaN(held) ? value : null;
  return held === value || (pixels instanceof Float32Array && held === Math.fround(value))
    ? value
    : null;
}

/**
 * Clips a GeoTIFF.
 *
 * @param tiff - The open file.
 * @param area - The area in longitude and latitude.
 * @param options - Progress and limits.
 * @returns The part inside, or that it is all or none of the file.
 * @throws {RasterClipError} If the file cannot be placed or read, or the part is too large.
 */
export async function clipRaster(
  tiff: GeoTIFF,
  area: ClipArea,
  options: RasterClipOptions = {},
): Promise<RasterClip> {
  const { image, mask: sourceMask } = await pagesOf(tiff);
  const fullWidth = image.getWidth();
  const fullHeight = image.getHeight();
  const placement = await placementOf(image);
  const clip = await clipInPixels(image, placement.affine, area);

  const all = clip.forBox([0, 0, fullWidth, fullHeight]);
  if (all === "inside") return { kind: "whole" };
  const [minX, minY, maxX, maxY] = clip.bounds;
  // A pixel counts by its center, so the ones the edge only grazes are left out.
  const left = Math.max(0, Math.ceil(minX - 0.5));
  const top = Math.max(0, Math.ceil(minY - 0.5));
  const right = Math.min(fullWidth, Math.floor(maxX - 0.5) + 1);
  const bottom = Math.min(fullHeight, Math.floor(maxY - 0.5) + 1);
  const width = right - left;
  const height = bottom - top;
  if (all === "outside" || width <= 0 || height <= 0) return { kind: "empty" };

  const samples = image.getSamplesPerPixel();
  for (let i = 1; i < samples; i++) {
    if (
      image.getBitsPerSample(i) !== image.getBitsPerSample(0) ||
      image.getSampleFormat(i) !== image.getSampleFormat(0)
    ) {
      throw new RasterClipError("unsupported", "The bands of the file differ in type.");
    }
  }
  const sourceColors = Number((await tagOf(image, 262)) ?? 1);
  const fromYCbCr = sourceColors === 6 && samples === 3;
  const extra = (await tagOf(image, 338)) as ArrayLike<number> | number | undefined;
  const lastExtra = typeof extra === "number" ? extra : extra?.[extra.length - 1];
  const hasAlpha = lastExtra === 1 || lastExtra === 2;

  const pixelBytes = image.getBytesPerPixel();
  const tileRows = Math.max(1, Math.floor(READ_BYTES / (width * TILE * pixelBytes)));
  const across = Math.ceil(width / TILE);
  const tiles: Uint8Array[] = [];
  const maskTiles: Uint8Array[] = [];
  const maxBytes = options.maxBytes ?? MAX_CLIP_BYTES;
  let size = 0;
  let kept = false;
  let dropped = false;
  let kind: { bits: number; format: number; predictor: number } | undefined;
  /** Whether what is left out is marked by a mask, for want of another way. */
  let masked = false;
  const total = width * height * pixelBytes;
  options.onProgress?.(0, total);

  for (let y = 0; y < height; y += tileRows * TILE) {
    const rows = Math.min(tileRows * TILE, height - y);
    const window = [left, top + y, right, top + y + rows];
    const [pixels, valid] = await Promise.all([
      image.readRasters({ window, interleave: true }) as unknown as Promise<Samples>,
      sourceMask?.readRasters({ window, interleave: true }) as unknown as
        | Promise<Uint8Array>
        | undefined,
    ]);
    if (fromYCbCr) yCbCrToRgb(pixels as Uint8Array);
    const noData = usableNoData(image, pixels);
    masked = noData === null && !hasAlpha;
    const fill = noData ?? 0;
    kind = {
      bits: pixels.BYTES_PER_ELEMENT * 8,
      format: sampleFormat(pixels),
      predictor: predictorOf(pixels),
    };
    const jobs: Promise<Uint8Array>[] = [];
    const maskJobs: Promise<Uint8Array>[] = [];
    for (let tileY = 0; tileY < rows; tileY += TILE) {
      for (let tileX = 0; tileX < across * TILE; tileX += TILE) {
        const tileWidth = Math.min(TILE, width - tileX);
        const tileHeight = Math.min(TILE, rows - tileY);
        const tile = pixels.slice(0, 0).constructor as new (length: number) => Samples;
        const out = new tile(TILE * TILE * samples).fill(fill) as Samples;
        const bits = new Uint8Array((TILE * TILE) / 8);
        const x0 = left + tileX;
        const y0 = top + y + tileY;
        const within = clip.forBox([x0, y0, x0 + tileWidth, y0 + tileHeight]);
        for (let row = 0; row < tileHeight; row++) {
          const from = (tileY + row) * width + tileX;
          const to = row * TILE;
          for (let column = 0; column < tileWidth; column++) {
            const inside =
              within === "inside" ||
              (within !== "outside" && within(x0 + column + 0.5, y0 + row + 0.5));
            if (!inside) {
              dropped = true;
              continue;
            }
            kept = true;
            const source = (from + column) * samples;
            const target = (to + column) * samples;
            for (let i = 0; i < samples; i++) out[target + i] = pixels[source + i];
            if (valid && !valid[from + column]) dropped = true;
            else bits[(to + column) >> 3] |= 128 >> (column & 7);
          }
        }
        jobs.push(deflate(predict(out, samples)));
        if (masked || valid) maskJobs.push(deflate(bits));
      }
    }
    for (const tile of await Promise.all(jobs)) {
      tiles.push(tile);
      size += tile.length;
    }
    for (const tile of await Promise.all(maskJobs)) {
      maskTiles.push(tile);
      size += tile.length;
    }
    if (size > maxBytes) {
      throw new RasterClipError("too-large", "The part to keep is too large to hold in memory.");
    }
    options.onProgress?.((y + rows) * width * pixelBytes, total);
  }
  if (!kept || !kind) return { kind: "empty" };

  const page = { width, height, samples, ...kind, tiles };
  const tags = [
    ...(await meaningTags(image, fromYCbCr ? 2 : sourceColors)),
    ...placement.tagsFrom(left, top),
  ];
  const pages = [{ ...page, tags }];
  if (dropped && maskTiles.length) {
    pages.push({
      width,
      height,
      samples: 1,
      bits: 1,
      format: 1,
      predictor: 1,
      tiles: maskTiles,
      tags: [
        { code: 254, type: "long", values: [4] },
        { code: 262, type: "short", values: [4] },
      ],
    });
  }
  return { kind: "part", data: tiffFile(pages) };
}

/** The name of a clipped raster: `dem.tif` becomes `dem.clipped.tif`. */
export function clippedRasterName(fileName: string): string {
  return `${fileName.replace(/\.tiff?$/i, "")}.clipped.tif`;
}
