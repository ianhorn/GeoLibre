import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import * as copc from "copc";
import proj4 from "proj4";
import { clipAreaOf, projectClip } from "../packages/plugins/src/plugins/copc-clip";
import {
  type CopcSubsetRequest,
  type CopcSubsetTools,
  subsetCopc,
} from "../packages/plugins/src/plugins/copc-subset";
import {
  filteredFileName,
  INVALID_RETURN,
  isFiltering,
  keepsNothing,
  MANY_RETURNS,
  OTHER_CLASSES,
  pointFilterTables,
  returnGroup,
} from "../packages/plugins/src/plugins/point-filter";
import { rangeReader } from "../packages/plugins/src/plugins/range-reader";
import { isCopcAsset } from "../packages/plugins/src/plugins/stac-pointclouds";
import {
  copcFile,
  type FixturePoint,
  lazEncoder,
  RECORD_LENGTH,
  threePointsFile,
} from "./helpers/copc-fixture";

test("returns fall into four separate groups, and impossible ones into none", () => {
  assert.equal(returnGroup(1, 1), "single");
  assert.equal(returnGroup(1, 3), "first");
  assert.equal(returnGroup(2, 3), "intermediate");
  assert.equal(returnGroup(3, 3), "last");
  for (const [number, count] of [
    [0, 0],
    [0, 2],
    [1, 0],
    [3, 2],
  ]) {
    assert.equal(returnGroup(number, count), null);
  }
});

test("the classes past the named ones are kept or dropped together", () => {
  const others = pointFilterTables({ classes: [2, OTHER_CLASSES] }).classes;
  assert.deepEqual(
    [others[2], others[1], others[22], others[23], others[64], others[255]],
    [1, 0, 0, 1, 1, 1],
  );
  const ground = pointFilterTables({ classes: [2] }).classes;
  assert.equal(
    ground.reduce((sum, value) => sum + value, 0),
    1,
  );
  assert.ok(pointFilterTables({}).classes.every((value) => value === 1));
  assert.ok(
    pointFilterTables({}).returns.every((value) => value === 1),
    "no return rule keeps points with no valid return",
  );
});

test("an empty list keeps nothing, and a missing one is no rule", () => {
  assert.equal(keepsNothing({ classes: [] }), true);
  assert.equal(keepsNothing({ classes: [2], returns: [] }), true);
  assert.equal(keepsNothing({}), false);
  assert.equal(isFiltering({}), false);
  assert.equal(isFiltering({ returns: ["last"] }), true);
  assert.equal(isFiltering({ returnCounts: [1] }), true);
  assert.equal(keepsNothing({ returnCounts: [] }), true);
  assert.equal(keepsNothing({ returns: ["single"], returnCounts: [2] }), true, "cannot both hold");
  assert.equal(keepsNothing({ returns: ["last"], returnCounts: [2] }), false);
});

test("the number of returns narrows the returns, and eight or more go together", () => {
  const byte = (number: number, count: number) => number | (count << 4);
  const twos = pointFilterTables({ returnCounts: [2] }).returns;
  assert.deepEqual(
    [twos[byte(1, 2)], twos[byte(2, 2)], twos[byte(1, 1)], twos[byte(2, 3)], twos[byte(3, 2)]],
    [1, 1, 0, 0, INVALID_RETURN],
  );
  const lastOfTwo = pointFilterTables({ returns: ["last"], returnCounts: [2] }).returns;
  assert.deepEqual(
    [lastOfTwo[byte(1, 2)], lastOfTwo[byte(2, 2)], lastOfTwo[byte(3, 3)]],
    [0, 1, 0],
  );
  const many = pointFilterTables({ returnCounts: [MANY_RETURNS] }).returns;
  assert.deepEqual([many[byte(1, 7)], many[byte(1, 8)], many[byte(15, 15)]], [0, 1, 1]);
});

test("results are named as plain LAZ files", () => {
  assert.equal(filteredFileName("N147E411.copc.laz", true), "N147E411.filtered.laz");
  assert.equal(filteredFileName("tile.COPC.LAZ", false), "tile.clipped.laz");
  assert.equal(filteredFileName("tile.laz", true), "tile.filtered.laz");
});

test("only assets that say they are COPC are offered the filter", () => {
  assert.equal(isCopcAsset({ href: "https://x.test/a.copc.laz?sig=1" }), true);
  assert.equal(
    isCopcAsset({ href: "https://x.test/a", type: "application/vnd.laszip+copc" }),
    true,
  );
  assert.equal(isCopcAsset({ href: "https://x.test/a.laz" }), false);
});

test("the clip area is the search shape, else its box, and never a point or line", () => {
  assert.equal(clipAreaOf(undefined, undefined), undefined);
  assert.equal(clipAreaOf([0, 0, 1, 1], { type: "Point", coordinates: [0, 0] }), undefined);
  assert.equal(clipAreaOf([0, 0, 1, 1], undefined)?.type, "Polygon");
  const across = clipAreaOf([170, 0, -170, 1], undefined);
  assert.equal(across?.type, "MultiPolygon");
  assert.equal(across?.coordinates.length, 2);
});

test("a box is settled whole unless the outline crosses it, holes included", () => {
  const ring = (a: number, b: number) => [
    [a, a],
    [b, a],
    [b, b],
    [a, b],
    [a, a],
  ];
  const clip = projectClip(
    { type: "Polygon", coordinates: [ring(0, 10), ring(4, 6)] },
    ([x, y]) => [x, y],
  );
  assert.equal(clip.forBox([1, 1, 2, 2]), "inside");
  assert.equal(clip.forBox([4.5, 4.5, 5.5, 5.5]), "outside");
  assert.equal(clip.forBox([20, 1, 21, 2]), "outside");
  assert.equal(clip.forBox([-5, 1, -4, 2]), "outside");
  const keeps = clip.forBox([-1, -1, 11, 11]);
  assert.ok(typeof keeps === "function");
  assert.deepEqual(
    [keeps(2, 5), keeps(5, 5), keeps(8, 5), keeps(-0.5, 5), keeps(10.5, 5)],
    [true, false, true, false, false],
  );
});

const UTM =
  'PROJCS["WGS 84 / UTM zone 16N",GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["latitude_of_origin",0],PARAMETER["central_meridian",-87],PARAMETER["scale_factor",0.9996],PARAMETER["false_easting",500000],PARAMETER["false_northing",0],UNIT["metre",1]]';
const VERTICAL = 'VERT_CS["NAVD88",VERT_DATUM["NAVD88",2005],UNIT["metre",1]]';
const CENTER: [number, number, number] = [500000, 4100000, 200];
const CUBE = { center: CENTER, radius: 512 };

/** A point `dx`, `dy` from the middle of the cloud. */
const at = (
  dx: number,
  dy: number,
  classification = 2,
  returnNumber = 1,
  returnCount = 1,
): FixturePoint => ({
  x: CENTER[0] + dx,
  y: CENTER[1] + dy,
  z: 200 + dx / 100,
  classification,
  returnNumber,
  returnCount,
});

const NODES = {
  "0-0-0-0": [at(-300, -300), at(300, 300, 5, 1, 3), at(0, 0, 7), at(10, 10, 2, 0, 0)],
  "1-0-0-0": [at(-400, -400), at(-100, -100, 5, 2, 3), at(-200, -200, 5, 3, 3)],
  "1-1-1-0": [at(100, 100, 6), at(400, 400, 64), at(200, 200, 2, 2, 2)],
};
const ALL = Object.values(NODES).flat();

/** Runs a subset over bytes in memory, recording what was read. */
async function run(
  file: Uint8Array,
  request: CopcSubsetRequest,
  more: Partial<CopcSubsetTools> = {},
) {
  const require = createRequire(import.meta.url);
  const { createLazPerf } = require("laz-perf/lib/node");
  const lazPerf = await createLazPerf();
  const reads: [number, number][] = [];
  const subset = await subsetCopc(request, {
    read: async (begin, end) => {
      reads.push([begin, end]);
      return file.slice(begin, end);
    },
    copc,
    lazPerf,
    encoder: lazEncoder(),
    ...more,
  });
  const records = subset.data
    ? await copc.Las.PointData.decompressFile(subset.data, lazPerf)
    : new Uint8Array();
  /** Which source points came through, by the number each carries in its extra bytes. */
  const view = new DataView(records.buffer, records.byteOffset, records.byteLength);
  const ids = Array.from({ length: records.length / RECORD_LENGTH }, (_, i) =>
    view.getUint16(i * RECORD_LENGTH + 30, true),
  );
  return { subset, records, ids, reads };
}

const idsWhere = (keep: (point: FixturePoint) => boolean): number[] =>
  ALL.flatMap((point, i) => (keep(point) ? [i] : []));

test("filters by class and by return, and counts points with no valid return", async () => {
  const file = copcFile(NODES, CUBE, UTM);
  const ground = await run(file, { filter: { classes: [2] } });
  assert.deepEqual(
    ground.ids,
    idsWhere((p) => p.classification === 2),
  );
  assert.equal(ground.subset.invalidReturns, 0, "a class rule alone keeps them");

  const last = await run(file, { filter: { classes: [2], returns: ["single", "last"] } });
  assert.deepEqual(
    last.ids,
    idsWhere(
      (p) => p.classification === 2 && p.returnCount > 0 && p.returnNumber === p.returnCount,
    ),
  );
  assert.equal(last.subset.invalidReturns, 1);

  const other = await run(file, { filter: { classes: [OTHER_CLASSES] } });
  assert.deepEqual(
    other.ids,
    idsWhere((p) => p.classification === 64),
  );
});

test("overlap goes by its flag or its old class, and noise by its two classes", async () => {
  const points = [at(0, 0), { ...at(1, 0), flags: 8 }, at(2, 0, 12), at(3, 0, 7), at(4, 0, 18)];
  const file = copcFile({ "0-0-0-0": points }, CUBE, UTM);
  assert.deepEqual((await run(file, { filter: { exclude: ["overlap"] } })).ids, [0, 3, 4]);
  assert.deepEqual((await run(file, { filter: { exclude: ["noise"] } })).ids, [0, 1, 2]);
  assert.equal(keepsNothing({ classes: [7, 18], exclude: ["noise"] }), true);
  assert.equal(isFiltering({ exclude: ["isolated"] }), true);
});

test("isolated points go by how many are near them in the whole file, in its own units", async () => {
  // Six together, the last two in another node and class; five together; and one alone.
  const nodes = {
    "0-0-0-0": [at(0, 0), at(1, 0), at(0, 1), at(1, 1), at(300, 300)],
    "1-1-1-0": [at(5, 5, 5), at(5, 6, 5), ...[0, 1, 2, 3, 4].map((i) => at(200 + i / 10, 200))],
  };
  const all = await run(copcFile(nodes, CUBE, UTM), { filter: { exclude: ["isolated"] } });
  assert.deepEqual(all.ids, [0, 1, 2, 3, 5, 6]);
  assert.equal(all.subset.isolated, 6);
  const header = copc.Las.Header.parse(all.subset.data as Uint8Array);
  assert.equal(header.pointCount, 6);
  assert.ok(header.max[0] < CENTER[0] + 6, "the extent is of what is left");

  const ground = await run(copcFile(nodes, CUBE, UTM), {
    filter: { classes: [2], exclude: ["isolated"] },
  });
  assert.deepEqual(ground.ids, [0, 1, 2, 3], "points of other classes still count as near");

  // The same numbers in feet: a cell is 13.1 of them, so points 20 apart are still neighbors.
  const spread = { "0-0-0-0": [0, 1, 2, 3, 4, 20].map((dx) => at(dx, 0)) };
  const feet = UTM.replace('UNIT["metre",1]', 'UNIT["US survey foot",0.304800609601219]');
  const isolated = { filter: { exclude: ["isolated" as const] } };
  assert.equal((await run(copcFile(spread, CUBE, UTM), isolated)).ids.length, 0);
  assert.equal((await run(copcFile(spread, CUBE, feet), isolated)).ids.length, 6);
  await assert.rejects(run(copcFile(spread, CUBE), isolated), { problem: "no-crs" });
});

test("the result is a plain LAS 1.4 LAZ file whose header describes what was kept", async () => {
  const file = copcFile(NODES, CUBE, UTM);
  const { subset, records } = await run(file, { filter: { classes: [5] } });
  const data = subset.data as Uint8Array;
  const header = copc.Las.Header.parse(data);
  assert.equal(header.pointCount, 3);
  assert.equal(header.pointDataRecordLength, RECORD_LENGTH);
  assert.deepEqual(header.pointCountByReturn.slice(0, 4), [1, 1, 1, 0]);
  assert.equal(header.evlrCount, 0);
  assert.deepEqual(
    header.min.map((value) => Math.round(value * 100) / 100),
    [499800, 4099800, 198],
  );
  assert.deepEqual(
    header.max.map((value) => Math.round(value * 100) / 100),
    [500300, 4100300, 203],
  );
  const vlrs = await copc.Las.Vlr.walk(async (a, b) => data.slice(a, b), header);
  assert.deepEqual(
    vlrs.map(({ userId, recordId }) => `${userId}/${recordId}`),
    ["LASF_Projection/2112", "laszip encoded/22204"],
    "the octree's records go, the coordinate system stays",
  );
  // Every byte of a kept record is the source's: GPS time and the extra bytes among them.
  const view = new DataView(records.buffer, records.byteOffset);
  assert.equal(view.getFloat64(22, true), 1001);
  assert.equal(view.getUint16(12, true), 1);
});

test("clips to the area and never reads the parts of the file outside it", async () => {
  const wkt = `COMPD_CS["UTM + height",${UTM},${VERTICAL}]`;
  const file = copcFile(NODES, CUBE, wkt);
  const inverse = (dx: number, dy: number) =>
    proj4(UTM, "EPSG:4326", [CENTER[0] + dx, CENTER[1] + dy]);
  const area = {
    type: "Polygon" as const,
    coordinates: [
      [inverse(50, 50), inverse(350, 50), inverse(350, 350), inverse(50, 350), inverse(50, 50)],
    ],
  };
  const pointsAt = copc.Las.Header.parse(file).pointDataOffset;
  /** Reads that start in the points, past the eight bytes that lead them. */
  const pointReads = (reads: [number, number][], end: number) =>
    reads.filter(([begin]) => begin >= pointsAt + 8 && begin < end);
  const hierarchyAt = copc.Las.Header.parse(file).evlrOffset;
  const { ids, reads } = await run(file, { filter: {}, clip: area });
  assert.deepEqual(
    ids,
    ALL.flatMap((p, i) => {
      const [dx, dy] = [p.x - CENTER[0], p.y - CENTER[1]];
      return dx > 50 && dx < 350 && dy > 50 && dy < 350 ? [i] : [];
    }),
  );
  assert.equal(pointReads(reads, hierarchyAt).length, 1, "nodes side by side share a request");

  const away = await run(file, {
    filter: {},
    clip: clipAreaOf([10, 10, 11, 11], undefined),
  });
  assert.equal(away.subset.data, null);
  assert.equal(away.subset.kept, 0);
  assert.equal(pointReads(away.reads, hierarchyAt).length, 0);
});

test("says why a file cannot be filtered", async () => {
  const clip = clipAreaOf([-87.1, 37, -86.9, 37.1], undefined);
  await assert.rejects(run(copcFile(NODES, CUBE), { filter: {}, clip }), { problem: "no-crs" });
  await assert.rejects(run(copcFile(NODES, CUBE, "nonsense"), { filter: {}, clip }), {
    problem: "no-crs",
  });
  await assert.rejects(run(new Uint8Array(500), { filter: { classes: [2] } }), {
    problem: "not-copc",
  });
  await assert.rejects(
    run(copcFile(NODES, CUBE), { filter: { classes: [2, 5] } }, { maxBytes: RECORD_LENGTH * 2 }),
    { problem: "too-large" },
  );
  // The limit is on what is kept, not on what the file holds.
  const small = await run(
    copcFile(NODES, CUBE),
    { filter: { classes: [OTHER_CLASSES] } },
    { maxBytes: RECORD_LENGTH },
  );
  assert.equal(small.subset.kept, 1);
});

test("a range read retries a busy server but not a refusal or one that ignores ranges", async () => {
  const answers = (statuses: number[]) => {
    const asked: string[] = [];
    const fetcher = (async (_url: unknown, init?: RequestInit) => {
      asked.push(new Headers(init?.headers).get("range") ?? "");
      return new Response("abc", { status: statuses.shift() ?? 206 });
    }) as typeof fetch;
    return { asked, read: rangeReader("https://x.test/a.copc.laz", fetcher, 0) };
  };
  const busy = answers([503, 429, 206]);
  assert.equal((await busy.read(10, 13)).length, 3);
  assert.deepEqual(busy.asked, ["bytes=10-12", "bytes=10-12", "bytes=10-12"]);
  const refused = answers([403]);
  await assert.rejects(refused.read(0, 1), /HTTP 403/);
  assert.equal(refused.asked.length, 1);
  const whole = answers([200]);
  await assert.rejects(whole.read(0, 1), /reading part of a file/);
  assert.equal(whole.asked.length, 1);
  await assert.rejects(answers([500, 500, 500]).read(0, 1), /HTTP 500/);
});

test("the browser test's file is the one the fixture builds", () => {
  const saved = readFileSync(new URL("../e2e/fixtures/three-points.copc.laz", import.meta.url));
  assert.deepEqual(new Uint8Array(saved), threePointsFile());
});
