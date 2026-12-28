import assert from "node:assert/strict";
import { test } from "node:test";
import { fromArrayBuffer } from "geotiff";
import proj4 from "proj4";
import { clipAreaOf } from "../packages/plugins/src/plugins/copc-clip";
import {
  clippedRasterName,
  clipRasters,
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
  return clipRasters([await open(file)], area, options);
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
    assert.equal(await tiff.getImageCount(), 2, "an overview, and no mask as nothing was left out");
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
    const result = await clipRasters([await open(file)], TRIANGLE);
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
  // The limit is on the whole file, to the byte.
  const whole = await clip(await flat(), box);
  assert.ok(whole.kind === "part");
  const { length } = whole.data;
  assert.equal((await clip(await flat(), box, { maxBytes: length })).kind, "part");
  await assert.rejects(clip(await flat(), box, { maxBytes: length - 1 }), {
    problem: "too-large",
  });
  assert.equal(clippedRasterName("dem.TIFF"), "dem.clipped.tif");
});

/** A square of one value in the grid of {@link degrees}, moved by whole or part pixels. */
const square = async (
  value: number,
  column: number,
  row: number,
  more: TiffTag[] = [],
  side = 100,
) => {
  const pixels = new Int16Array(side * side).fill(value);
  return rasterOf(pixels, side, 1, [
    { code: 33550, type: "double", values: [0.01, 0.01, 0] },
    { code: 33922, type: "double", values: [0, 0, 0, 10 + column / 100, 50 - row / 100, 0] },
    { code: 34735, type: "short", values: WGS84 },
    ...more,
  ]);
};
const NO_DATA: TiffTag = { code: 42113, text: "-1" };

async function merge(files: Uint8Array[], bbox: [number, number, number, number]) {
  const area = clipAreaOf(bbox, undefined);
  assert.ok(area);
  const result = await clipRasters(await Promise.all(files.map(open)), area);
  assert.ok(result.kind === "part");
  const tiff = await open(result.data);
  const image = await tiff.getImage(0);
  const pixels = (await image.readRasters({ interleave: true })) as unknown as Samples;
  return { tiff, image, at: (x: number, y: number) => pixels[y * image.getWidth() + x] };
}

test("neighboring files become one, whichever comes first", async () => {
  // The second file is up and to the left, so the result starts before the first one does.
  const files = [await square(5, 0, 0, [NO_DATA]), await square(6, -100, -50, [NO_DATA])];
  for (const order of [files, files.toReversed()]) {
    const { image, at } = await merge(order, [9.5, 49.2, 10.5, 50.4]);
    assert.deepEqual([image.getWidth(), image.getHeight()], [100, 120]);
    assert.deepEqual(
      image
        .getOrigin()
        .slice(0, 2)
        .map((v) => Math.round(v * 100)),
      [950, 5040],
    );
    // Left half: the second file down to row 90. Right half: the first from row 40.
    assert.deepEqual([at(0, 0), at(49, 89), at(49, 90)], [6, 6, -1]);
    assert.deepEqual([at(50, 39), at(50, 40), at(99, 119)], [-1, 5, 5]);
  }
});

test("where files overlap the first with a value is used, and gaps in it are filled", async () => {
  const holed = new Int16Array(10_000).fill(5);
  holed[50 * 100 + 60] = -1;
  const first = await rasterOf(holed, 100, 1, [...degrees(100), NO_DATA]);
  const second = await square(6, 50, 0, [NO_DATA]);
  const { at } = await merge([first, second], [10, 49, 11.5, 50]);
  assert.deepEqual([at(49, 50), at(60, 50), at(61, 50), at(120, 50)], [5, 6, 5, 6]);
});

test("a gap between files is masked when there is no no-data value", async () => {
  const { tiff } = await merge(
    [await square(5, 0, 0), await square(6, 110, 0)],
    [10, 49, 12.1, 50],
  );
  const mask = (await (await tiff.getImage(1)).readRasters({ interleave: true })) as unknown;
  assert.deepEqual(Array.from((mask as Uint8Array).subarray(98, 112)), [
    1,
    1,
    ...Array(10).fill(0),
    1,
    1,
  ]);
});

test("files that do not line up are not merged", async () => {
  const first = await square(5, 0, 0, [NO_DATA]);
  const box: [number, number, number, number] = [10, 49, 12, 50];
  const others: Record<string, Uint8Array> = {
    "half a pixel off": await square(6, 100.5, 0, [NO_DATA]),
    "another no-data value": await square(6, 100, 0),
    "another type": await rasterOf(new Uint8Array(10_000), 100, 1, [...degrees(100), NO_DATA]),
    "another pixel size": await rasterOf(new Int16Array(2500), 50, 1, [...degrees(50), NO_DATA]),
    "another projection": await rasterOf(new Int16Array(10_000), 100, 1, [
      ...degrees(100).slice(0, 2),
      { code: 34735, type: "short", values: UTM16 },
      NO_DATA,
    ]),
  };
  for (const [what, other] of Object.entries(others)) {
    await assert.rejects(merge([first, other], box), { problem: "mismatch" }, what);
  }
});

test("overviews average measurements, skipping gaps, and pick among codes", async () => {
  const side = 1100;
  for (const [type, expected] of [
    [Float32Array, 2],
    [Uint8Array, 1],
  ] as const) {
    // Every block of four pixels is 1, 2, 3 and no data.
    const pixels = new type(side * side);
    for (let i = 0; i < pixels.length; i++) {
      pixels[i] = [1, 2, 3, 200][(Math.floor(i / side) % 2) * 2 + ((i % side) % 2)];
    }
    const file = await rasterOf(pixels, side, 1, [...degrees(side), { code: 42113, text: "200" }]);
    const edge = 2 / side;
    const { tiff } = await part(file, [10 + edge, 49 + edge, 11 - edge, 50 - edge]);
    const sizes: number[] = [];
    for (let i = 0; i < (await tiff.getImageCount()); i++) {
      const image = await tiff.getImage(i);
      sizes.push(image.getWidth());
      if (!i) continue;
      const values = (await image.readRasters({ interleave: true })) as unknown as Samples;
      assert.ok(values.every((value) => value === expected));
    }
    assert.deepEqual(sizes, [1096, 548, 274]);
  }
});

test("a file that grows past the limit is given up on, not finished", async () => {
  // Large enough to be read in three goes.
  const side = 3000;
  const pixels = new Float64Array(side * side);
  for (let i = 0, seed = 1; i < pixels.length; i++) {
    seed = (seed * 48271) % 2147483647;
    pixels[i] = seed / 7;
  }
  const area = clipAreaOf([10.001, 49.001, 10.999, 49.999], undefined);
  assert.ok(area);
  const seen: number[] = [];
  const tiff = await open(await rasterOf(pixels, side, 1, degrees(side)));
  const options = { maxBytes: 1_000_000, onProgress: (done: number) => seen.push(done) };
  await assert.rejects(clipRasters([tiff], area, options), { problem: "too-large" });
  assert.ok((seen.at(-1) ?? 0) < pixels.byteLength / 2, `stopped at ${seen.at(-1)}`);
});
