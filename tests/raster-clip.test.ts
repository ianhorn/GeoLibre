import assert from "node:assert/strict";
import { test } from "node:test";
import { fromArrayBuffer } from "geotiff";
import proj4 from "proj4";
import { clipAreaOf } from "../packages/plugins/src/plugins/copc-clip";
import {
  clippedRasterName,
  clipRaster,
  type RasterClipOptions,
} from "../packages/plugins/src/plugins/raster-clip";
import {
  deflate,
  predict,
  predictorOf,
  sampleFormat,
  type Samples,
  TILE,
  type TiffPage,
  type TiffTag,
  tiffFile,
} from "../packages/plugins/src/plugins/tiled-tiff";

/** Lays interleaved pixels out as deflated tiles. */
async function tilesOf(pixels: Samples, width: number, height: number, samples: number) {
  const tiles: Uint8Array[] = [];
  for (let y = 0; y < height; y += TILE) {
    for (let x = 0; x < width; x += TILE) {
      const tile = new (pixels.constructor as new (n: number) => Samples)(TILE * TILE * samples);
      for (let row = 0; row < Math.min(TILE, height - y); row++) {
        const from = ((y + row) * width + x) * samples;
        tile.set(
          pixels.subarray(from, from + Math.min(TILE, width - x) * samples),
          row * TILE * samples,
        );
      }
      tiles.push(await deflate(predict(tile, samples)));
    }
  }
  return tiles;
}

const UTM16 = [1, 1, 0, 2, 1024, 0, 1, 1, 3072, 0, 1, 32616];
const WGS84 = [1, 1, 0, 2, 1024, 0, 1, 2, 2048, 0, 1, 4326];
/** Longitude 10 to 11 and latitude 50 to 49 over the pixels of a `size` wide square. */
const degrees = (size: number): TiffTag[] => [
  { code: 33550, type: "double", values: [1 / size, 1 / size, 0] },
  { code: 33922, type: "double", values: [0, 0, 0, 10, 50, 0] },
  { code: 34735, type: "short", values: WGS84 },
];

async function rasterOf(
  pixels: Samples,
  width: number,
  samples: number,
  tags: TiffTag[],
  morePages: TiffPage[] = [],
): Promise<Uint8Array> {
  const height = pixels.length / samples / width;
  return tiffFile([
    {
      width,
      height,
      samples,
      bits: pixels.BYTES_PER_ELEMENT * 8,
      format: sampleFormat(pixels),
      predictor: predictorOf(pixels),
      tiles: await tilesOf(pixels, width, height, samples),
      tags: [{ code: 262, type: "short", values: [1] }, ...tags],
    },
    ...morePages,
  ]);
}

const open = (file: Uint8Array) =>
  fromArrayBuffer(file.buffer.slice(file.byteOffset, file.byteOffset + file.length) as ArrayBuffer);

async function clip(
  file: Uint8Array,
  bbox: [number, number, number, number],
  options?: RasterClipOptions,
) {
  const area = clipAreaOf(bbox, undefined);
  assert.ok(area);
  return clipRaster(await open(file), area, options);
}

/** Clips and opens the result. */
async function part(file: Uint8Array, bbox: [number, number, number, number]) {
  const result = await clip(file, bbox);
  assert.ok(result.kind === "part");
  const tiff = await open(result.data);
  const image = await tiff.getImage(0);
  const pixels = (await image.readRasters({ interleave: true })) as unknown as Samples;
  return { tiff, image, pixels };
}

const TYPES: [string, new (n: number) => Samples, number][] = [
  ["uint8", Uint8Array, 1],
  ["int8", Int8Array, -1],
  ["uint16", Uint16Array, 11],
  ["int16", Int16Array, -11],
  ["uint32", Uint32Array, 70_001],
  ["int32", Int32Array, -70_001],
  ["float32", Float32Array, 0.37],
  ["float64", Float64Array, -0.1],
];

for (const [name, type, step] of TYPES) {
  test(`${name} pixels keep their type, value and place, across tiles`, async () => {
    const size = 1200;
    const samples = 2;
    const source = new type(size * size * samples);
    for (let i = 0; i < source.length; i++) source[i] = (i % 9973) * step;
    const file = await rasterOf(source, size, samples, degrees(size));
    // Columns 100 to 1000 and rows 300 to 900: more than a tile each way, and off the tile grid.
    const { image, pixels, tiff } = await part(file, [
      10 + 100 / size,
      50 - 900 / size,
      10 + 1000 / size,
      50 - 300 / size,
    ]);
    assert.deepEqual([image.getWidth(), image.getHeight()], [900, 600]);
    assert.equal(pixels.constructor, type);
    const wrong = pixels.findIndex((value, i) => {
      const pixel = Math.floor(i / samples);
      const at = (300 + Math.floor(pixel / 900)) * size + 100 + (pixel % 900);
      return !Object.is(value, source[at * samples + (i % samples)]);
    });
    assert.equal(wrong, -1);
    const [x, y] = image.getOrigin();
    assert.ok(Math.abs(x - (10 + 100 / size)) < 1e-9 && Math.abs(y - (50 - 300 / size)) < 1e-9);
    assert.equal(await tiff.getImageCount(), 1, "nothing was left out, so there is no mask");
  });
}

/** One degree of 100 pixels a side, all of value 7. */
const flat = (tags: TiffTag[] = [], samples = 1) =>
  rasterOf(new Uint8Array(100 * 100 * samples).fill(7), 100, samples, [...degrees(100), ...tags]);

const TRIANGLE = {
  type: "Polygon" as const,
  coordinates: [
    [
      [10, 49],
      [11, 49],
      [10, 50],
      [10, 49],
    ],
  ],
};

test("pixels outside a polygon are no-data, or masked when the file has no such value", async () => {
  const outside = (i: number) => {
    const [column, row] = [(i % 100) + 0.5, Math.floor(i / 100) + 0.5];
    return column > row;
  };
  const half = async (file: Uint8Array) => {
    const result = await clipRaster(await open(file), TRIANGLE);
    assert.ok(result.kind === "part");
    const tiff = await open(result.data);
    const read = async (page: number) =>
      (await (await tiff.getImage(page)).readRasters({ interleave: true })) as unknown as Samples;
    return { pages: await tiff.getImageCount(), read };
  };
  // The diagonal's own pixels have their centers on the edge, so either answer is right for them.
  const check = (pixels: Samples, where: (i: number) => number) =>
    pixels.every((value, i) => i % 101 === 0 || value === where(i));

  const declared = await half(await flat([{ code: 42113, text: "255" }]));
  assert.equal(declared.pages, 1);
  assert.ok(check(await declared.read(0), (i) => (outside(i) ? 255 : 7)));

  for (const tags of [[], [{ code: 42113, text: "-9999" }]]) {
    const undeclared = await half(await flat(tags));
    assert.equal(undeclared.pages, 2);
    assert.ok(check(await undeclared.read(1), (i) => (outside(i) ? 0 : 1)));
  }

  const alpha = await half(await flat([{ code: 338, type: "short", values: [2] }], 2));
  assert.equal(alpha.pages, 1);
  const pixels = await alpha.read(0);
  assert.deepEqual([pixels[99 * 2 + 1], pixels[99 * 100 * 2 + 1]], [0, 7]);
});

test("a mask the file already has is carried over", async () => {
  const bits = new Uint8Array((TILE * TILE) / 8);
  for (let row = 0; row < 100; row++) bits.fill(0xff, (row * TILE) / 8, (row * TILE) / 8 + 5);
  const maskPage: TiffPage = {
    width: 100,
    height: 100,
    samples: 1,
    bits: 1,
    format: 1,
    predictor: 1,
    tiles: [await deflate(bits)],
    tags: [
      { code: 254, type: "long", values: [4] },
      { code: 262, type: "short", values: [4] },
    ],
  };
  const file = await rasterOf(new Uint8Array(10_000).fill(7), 100, 1, degrees(100), [maskPage]);
  const { tiff } = await part(file, [10.2, 49.2, 10.6, 49.8]);
  const mask = await (await tiff.getImage(1)).readRasters({ interleave: true });
  const values = mask as unknown as Uint8Array;
  // The source keeps columns 0 to 39, which are 0 to 19 of the part.
  assert.deepEqual([values.length, values[19], values[20]], [40 * 60, 1, 0]);
});

test("the area is placed through the file's projection, whether pixels are areas or points", async () => {
  const toUtm = proj4("EPSG:4326", "+proj=utm +zone=16 +datum=WGS84 +units=m");
  const [x, y] = toUtm.forward([-86.5, 37.5]);
  const source = Uint16Array.from({ length: 200 * 200 }, (_, i) => i);
  for (const [raster, half] of [
    [1, 0],
    [2, 0.5],
  ]) {
    // Ten meters a pixel, with the point in the middle of pixel (100, 100).
    const file = await rasterOf(source, 200, 1, [
      { code: 33550, type: "double", values: [10, 10, 0] },
      {
        code: 33922,
        type: "double",
        values: [0, 0, 0, x - (100.5 - half) * 10, y + (100.5 - half) * 10, 0],
      },
      {
        code: 34735,
        type: "short",
        values: [
          ...UTM16.slice(0, 3),
          3,
          ...UTM16.slice(4, 8),
          1025,
          0,
          1,
          raster,
          ...UTM16.slice(8),
        ],
      },
    ]);
    const d = 0.00002; // about two meters: only that pixel's center is inside
    const { image, pixels } = await part(file, [-86.5 - d, 37.5 - d, -86.5 + d, 37.5 + d]);
    assert.deepEqual([image.getWidth(), image.getHeight(), pixels[0]], [1, 1, 100 * 200 + 100]);
  }
});

test("a file all inside is left as it is, and one outside gives nothing", async () => {
  const file = await flat();
  assert.equal((await clip(file, [9, 48, 12, 51])).kind, "whole");
  assert.equal((await clip(file, [20, 48, 21, 51])).kind, "empty");
});

test("what a file means is kept, but not the statistics of the whole", async () => {
  const metadata =
    '<GDALMetadata>\n  <Item name="STATISTICS_MEAN" sample="0">7</Item>\n  <Item name="DESCRIPTION" sample="0" role="description">Red</Item>\n</GDALMetadata>';
  const colors = Array.from({ length: 768 }, (_, i) => i * 10);
  const file = await flat([
    { code: 42112, text: metadata },
    { code: 320, type: "short", values: colors },
  ]);
  const { image } = await part(file, [10.2, 49.2, 10.6, 49.8]);
  const kept = String(await image.getFileDirectory().loadValue(42112));
  assert.ok(kept.includes("Red") && !kept.includes("STATISTICS"));
  assert.deepEqual(
    Object.entries(image.getGeoKeys() ?? {}),
    Object.entries((await (await open(file)).getImage(0)).getGeoKeys() ?? {}),
  );
});

test("says why a file cannot be clipped", async () => {
  const pixels = new Uint8Array(100).fill(1);
  const box: [number, number, number, number] = [10.2, 49.2, 10.6, 49.8];
  await assert.rejects(clip(await rasterOf(pixels, 10, 1, []), box), { problem: "no-crs" });
  await assert.rejects(clip(await rasterOf(pixels, 10, 1, degrees(10).slice(0, 2)), box), {
    problem: "no-crs",
  });
  await assert.rejects(clip(await flat(), box, { maxBytes: 10 }), { problem: "too-large" });
  assert.equal(clippedRasterName("dem.TIFF"), "dem.clipped.tif");
});
