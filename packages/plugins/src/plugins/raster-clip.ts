/**
 * The part of one or more remote GeoTIFFs inside an area, as one GeoTIFF.
 *
 * Only the blocks the area overlaps are fetched. Pixels keep their type, values and position: there
 * is no resampling, so files are only merged when their pixels line up. The area is projected into
 * those pixels, and a pixel is inside when its center is. Pixels outside, in the corners a rectangle
 * of pixels has to include, become no-data where the file has a no-data value, transparent where it
 * has an alpha band, and otherwise are marked by a mask in the file, as GDAL does.
 */
import type { GeoTIFF, GeoTIFFImage } from "geotiff";
import proj4 from "proj4";
import { type ClipArea, projectClip, type ProjectedClip } from "./copc-clip";
import { geoKeysProjection } from "./geokeys-projection";
import { RasterPyramid, type SamplesType } from "./raster-pyramid";
import { type Samples, TILE, type TiffTag, tiffFile } from "./tiled-tiff";

/** Most compressed bytes one result may hold: they are in memory until saved. */
export const MAX_CLIP_BYTES = 1024 ** 3;
/** Pixels are read a band of tile rows at a time, about this many bytes of them. */
const READ_BYTES = 32 * 1024 * 1024;

/** Why a raster could not be clipped, for the panel to put in the user's language. */
export type RasterClipProblem = "no-crs" | "too-large" | "unsupported" | "mismatch";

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
  /** The area holds none of the files. */
  | { kind: "empty" }
  /** There is one file and the area holds all of it, so the file itself is the answer. */
  | { kind: "whole" }
  | { kind: "part"; data: Uint8Array };

export interface RasterClipOptions {
  /** Pixel bytes handled so far, and how many there are to handle. */
  onProgress?: (done: number, total: number) => void;
  /** The most bytes the file may take, when that is less than {@link MAX_CLIP_BYTES}. */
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

/** One of the files, open. */
interface Source {
  image: GeoTIFFImage;
  mask?: GeoTIFFImage;
  width: number;
  height: number;
  samples: number;
  type: SamplesType;
  photometric: number;
  fromYCbCr: boolean;
  hasAlpha: boolean;
  noData: number | null;
  placement: Placement;
  /** The proj4 definition of its CRS. */
  projection: string;
  /** Where the file places pixels by their centers, the corner is half a pixel before. */
  half: number;
}

async function sourceOf(tiff: GeoTIFF): Promise<Source> {
  const { image, mask } = await pagesOf(tiff);
  const samples = image.getSamplesPerPixel();
  for (let i = 1; i < samples; i++) {
    if (
      image.getBitsPerSample(i) !== image.getBitsPerSample(0) ||
      image.getSampleFormat(i) !== image.getSampleFormat(0)
    ) {
      throw new RasterClipError("unsupported", "The bands of the file differ in type.");
    }
  }
  const placement = await placementOf(image);
  const geoKeys = (image.getGeoKeys() ?? undefined) as Record<string, unknown> | undefined;
  const projection = await geoKeysProjection(geoKeys);
  if (!projection) {
    throw new RasterClipError("no-crs", "The file has no coordinate system that can be read.");
  }
  const colors = Number((await tagOf(image, 262)) ?? 1);
  const fromYCbCr = colors === 6 && samples === 3;
  const extra = (await tagOf(image, 338)) as ArrayLike<number> | number | undefined;
  const lastExtra = typeof extra === "number" ? extra : extra?.[extra.length - 1];
  const one = image.getArrayForSample(0, 1) as Samples;
  return {
    image,
    mask,
    width: image.getWidth(),
    height: image.getHeight(),
    samples,
    type: one.constructor as SamplesType,
    photometric: fromYCbCr ? 2 : colors,
    fromYCbCr,
    hasAlpha: lastExtra === 1 || lastExtra === 2,
    noData: usableNoData(image, one),
    placement,
    projection,
    half: Number(geoKeys?.GTRasterTypeGeoKey) === 2 ? 0.5 : 0,
  };
}

/** How far from whole a file's offset may be, in pixels, and still count as lined up. */
const ALIGNED = 0.01;

/**
 * Where a file's first pixel falls among the pixels of the first file.
 *
 * @throws {RasterClipError} `mismatch` if they cannot be one image without resampling.
 */
async function offsetIn(first: Source, source: Source): Promise<[number, number]> {
  const mismatch = (what: string) =>
    new RasterClipError("mismatch", `The files differ in ${what}, so they cannot be merged.`);
  if (source.projection !== first.projection || source.half !== first.half) {
    throw mismatch("projection");
  }
  if (
    source.samples !== first.samples ||
    source.type !== first.type ||
    source.photometric !== first.photometric ||
    source.hasAlpha !== first.hasAlpha
  ) {
    throw mismatch("bands");
  }
  // A value one file uses for no data may be a real one in the other.
  if (!Object.is(source.noData, first.noData)) throw mismatch("no-data value");
  if (first.photometric === 3) {
    const [mine, theirs] = await Promise.all([tagOf(first.image, 320), tagOf(source.image, 320)]);
    if (String(mine) !== String(theirs)) throw mismatch("colors");
  }
  const [a, b, c, d, e, f] = first.placement.affine;
  const other = source.placement.affine;
  const determinant = a * e - b * d;
  // Over the whole file the difference in pixel size may not add up to a shift.
  const span = Math.max(source.width, source.height);
  const pixel = Math.sqrt(Math.abs(determinant));
  for (const i of [0, 1, 3, 4]) {
    if ((Math.abs(other[i] - first.placement.affine[i]) / pixel) * span > ALIGNED) {
      throw mismatch("pixel size");
    }
  }
  const column = (e * (other[2] - c) - b * (other[5] - f)) / determinant;
  const row = (a * (other[5] - f) - d * (other[2] - c)) / determinant;
  const whole: [number, number] = [Math.round(column), Math.round(row)];
  if (Math.abs(column - whole[0]) > ALIGNED || Math.abs(row - whole[1]) > ALIGNED) {
    throw mismatch("pixel position");
  }
  return whole;
}

/** The area in the file's pixels: x is the column and y the row, counted from the outer corner. */
function clipInPixels(source: Source, area: ClipArea): ProjectedClip {
  const [a, b, c, d, e, f] = source.placement.affine;
  const determinant = a * e - b * d;
  const converter = proj4("EPSG:4326", source.projection);
  return projectClip(area, (position) => {
    const [x, y] = converter.forward(position) as [number, number];
    return [
      (e * (x - c) - b * (y - f)) / determinant + source.half,
      (a * (y - f) - d * (x - c)) / determinant + source.half,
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

/** The tags that say what the pixels mean: how each image looks, and what is said once for the file. */
async function meaningTags(
  image: GeoTIFFImage,
  photometric: number,
): Promise<{ look: TiffTag[]; whole: TiffTag[] }> {
  const whole: TiffTag[] = [];
  const look: TiffTag[] = [{ code: 262, type: "short", values: [photometric] }];
  const extra = (await tagOf(image, 338)) as ArrayLike<number> | number | undefined;
  if (extra !== undefined) {
    look.push({ code: 338, type: "short", values: typeof extra === "number" ? [extra] : extra });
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
    look.push({ code: 320, type: "short", values });
  }
  const keys = (await tagOf(image, 34735)) as ArrayLike<number> | undefined;
  if (keys) whole.push({ code: 34735, type: "short", values: keys });
  const numbers = (await tagOf(image, 34736)) as ArrayLike<number> | undefined;
  if (numbers) whole.push({ code: 34736, type: "double", values: numbers });
  for (const code of [34737, 42112, 42113]) {
    const text = await tagOf(image, code);
    if (typeof text !== "string") continue;
    // The statistics GDAL notes are of the whole file.
    const kept =
      code === 42112
        ? text.replace(/\s*<Item\b[^>]*\bname="STATISTICS_[^>]*>[^<]*<\/Item>/g, "")
        : text;
    whole.push({ code, text: kept.replace(/\0+$/, "") });
  }
  return { look, whole };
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

/** The columns and rows of a rectangle of pixels: left, top, right, bottom. */
type Window = [number, number, number, number];

const overlap = (a: Window, b: Window): Window | null => {
  const both: Window = [
    Math.max(a[0], b[0]),
    Math.max(a[1], b[1]),
    Math.min(a[2], b[2]),
    Math.min(a[3], b[3]),
  ];
  return both[0] < both[2] && both[1] < both[3] ? both : null;
};

/** A file placed among the pixels of the first, and the part of it to read. */
interface Piece {
  source: Source;
  offset: [number, number];
  window: Window;
}

/** Rows of the result being put together. */
interface Rows {
  window: Window;
  pixels: Samples;
  /** For each pixel, whether it has a value yet. */
  valid: Uint8Array;
}

/**
 * Reads what a file has for some rows and puts it where no file before it had a value.
 *
 * @returns Whether any pixel was inside the area.
 */
async function paint(rows: Rows, piece: Piece, clip: ProjectedClip): Promise<boolean> {
  const part = overlap(rows.window, piece.window);
  if (!part) return false;
  const { source, offset } = piece;
  const { samples, noData, hasAlpha } = source;
  const window = part.map((value, i) => value - offset[i % 2]);
  const [pixels, unmasked] = await Promise.all([
    source.image.readRasters({ window, interleave: true }) as unknown as Promise<Samples>,
    source.mask?.readRasters({ window, interleave: true }) as unknown as
      | Promise<Uint8Array>
      | undefined,
  ]);
  if (source.fromYCbCr) yCbCrToRgb(pixels as Uint8Array);
  const held = pixels.slice(0, 1);
  held[0] = noData ?? 0;
  const empty = noData === null ? undefined : held[0];
  /** Whether a pixel holds a value, going by the file itself. */
  const hasValue = (pixel: number): boolean => {
    if (unmasked && !unmasked[pixel]) return false;
    if (hasAlpha && !pixels[pixel * samples + samples - 1]) return false;
    if (empty === undefined) return true;
    for (let i = 0; i < samples; i++) {
      const value = pixels[pixel * samples + i];
      if (value !== empty && !(Number.isNaN(value) && Number.isNaN(empty))) return true;
    }
    return false;
  };
  const [left, top, right, bottom] = part;
  const width = right - left;
  const outWidth = rows.window[2] - rows.window[0];
  let any = false;
  // In blocks, most of which the clip settles whole.
  for (let y = top; y < bottom; y += TILE) {
    for (let x = left; x < right; x += TILE) {
      const endX = Math.min(right, x + TILE);
      const endY = Math.min(bottom, y + TILE);
      const within = clip.forBox([x, y, endX, endY]);
      if (within === "outside") continue;
      for (let row = y; row < endY; row++) {
        const from = (row - top) * width - left;
        const to = (row - rows.window[1]) * outWidth - rows.window[0];
        for (let column = x; column < endX; column++) {
          if (within !== "inside" && !within(column + 0.5, row + 0.5)) continue;
          any = true;
          const target = to + column;
          if (rows.valid[target] || !hasValue(from + column)) continue;
          rows.valid[target] = 1;
          for (let i = 0; i < samples; i++) {
            rows.pixels[target * samples + i] = pixels[(from + column) * samples + i];
          }
        }
      }
    }
  }
  return any;
}

/**
 * Clips GeoTIFFs and merges them into one. Where files overlap, the first with a value has the say.
 *
 * @param tiffs - The open files, at least one.
 * @param area - The area in longitude and latitude.
 * @param options - Progress and limits.
 * @returns The part inside, or that it is all of a single file or none of any.
 * @throws {RasterClipError} If a file cannot be placed or read, the files do not line up, or the
 *   part is too large.
 */
export async function clipRasters(
  tiffs: readonly GeoTIFF[],
  area: ClipArea,
  options: RasterClipOptions = {},
): Promise<RasterClip> {
  const sources = await Promise.all(tiffs.map(sourceOf));
  const [first] = sources;
  const clip = clipInPixels(first, area);
  const [minX, minY, maxX, maxY] = clip.bounds;
  // A pixel counts by its center, so the ones the edge only grazes are left out.
  const wanted: Window = [
    Math.ceil(minX - 0.5),
    Math.ceil(minY - 0.5),
    Math.floor(maxX - 0.5) + 1,
    Math.floor(maxY - 0.5) + 1,
  ];
  const pieces: Piece[] = [];
  for (const source of sources) {
    const offset = await offsetIn(first, source);
    const extent: Window = [
      offset[0],
      offset[1],
      offset[0] + source.width,
      offset[1] + source.height,
    ];
    const within = clip.forBox(extent);
    if (within === "inside" && sources.length === 1) return { kind: "whole" };
    const window = within === "outside" ? null : overlap(extent, wanted);
    if (window) pieces.push({ source, offset, window });
  }
  if (!pieces.length) return { kind: "empty" };
  const left = Math.min(...pieces.map(({ window }) => window[0]));
  const top = Math.min(...pieces.map(({ window }) => window[1]));
  const right = Math.max(...pieces.map(({ window }) => window[2]));
  const bottom = Math.max(...pieces.map(({ window }) => window[3]));
  const width = right - left;
  const height = bottom - top;

  const { samples, type, noData, hasAlpha, photometric } = first;
  const fill = noData ?? 0;
  const float = new type(1);
  const pyramid = new RasterPyramid(width, height, {
    samples,
    type,
    fill,
    // One band of whole numbers may be codes, which have no average.
    average:
      photometric !== 3 &&
      (samples > 1 || float instanceof Float32Array || float instanceof Float64Array),
    mask: (noData === null && !hasAlpha) || pieces.some(({ source }) => source.mask),
  });
  const rowBytes = width * samples * float.BYTES_PER_ELEMENT;
  const step = TILE * Math.max(1, Math.floor(READ_BYTES / (rowBytes * TILE)));
  const maxBytes = Math.min(options.maxBytes ?? MAX_CLIP_BYTES, MAX_CLIP_BYTES);
  const checkSize = (bytes: number): void => {
    if (bytes > maxBytes) throw new RasterClipError("too-large", "The part to keep is too large.");
  };
  let any = false;
  options.onProgress?.(0, height * rowBytes);
  for (let y = top; y < bottom; y += step) {
    const end = Math.min(bottom, y + step);
    const pixels = new type((end - y) * width * samples);
    if (fill) pixels.fill(fill);
    const rows: Rows = {
      window: [left, y, right, end],
      pixels,
      valid: new Uint8Array((end - y) * width),
    };
    // One after another, so that the first file with a value is the one that has the say.
    for (const piece of pieces) if (await paint(rows, piece, clip)) any = true;
    await pyramid.push(rows.pixels, rows.valid);
    checkSize(pyramid.size);
    options.onProgress?.((end - top) * rowBytes, height * rowBytes);
  }
  if (!any) return { kind: "empty" };
  const { look, whole } = await meaningTags(first.image, photometric);
  const place = first.placement.tagsFrom(left, top);
  const data = tiffFile(pyramid.allPages([...look, ...whole, ...place], look));
  checkSize(data.length); // the directories come on top of the pixels
  return { kind: "part", data };
}

/** The name of a clipped raster: `dem.tif` becomes `dem.clipped.tif`. */
export function clippedRasterName(fileName: string): string {
  return `${fileName.replace(/\.tiff?$/i, "")}.clipped.tif`;
}
