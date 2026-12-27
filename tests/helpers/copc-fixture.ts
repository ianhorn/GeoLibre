/** Builds a small COPC file in memory, so octree reading can be tested without a network. */
import { readFileSync } from "node:fs";
import {
  compress_points,
  initSync,
  laszip_vlr_data,
} from "../../packages/plugins/src/plugins/point-cloud-annotation/laz-encoder/laz_encoder.js";

export interface FixturePoint {
  /** In the file's coordinates. */
  x: number;
  y: number;
  z: number;
  classification: number;
  returnNumber: number;
  returnCount: number;
  /** The class flags: 8 is overlap. */
  flags?: number;
}

/** Point format 6 with two extra bytes, which must survive a copy. */
export const RECORD_LENGTH = 32;
const EXTRA_BYTES = 2;
const HEADER = 375;
export const SCALE = 0.01;

/** The LAZ encoder, started from the file on disk rather than a served asset. */
export function lazEncoder() {
  initSync({
    module: readFileSync(
      new URL(
        "../../packages/plugins/src/plugins/point-cloud-annotation/laz-encoder/laz_encoder_bg.wasm",
        import.meta.url,
      ),
    ),
  });
  return { compress_points, laszip_vlr_data };
}

/** The uncompressed records of some points; the intensity and extra bytes number them. */
export function recordsOf(points: readonly FixturePoint[], first = 0): Uint8Array {
  const bytes = new Uint8Array(points.length * RECORD_LENGTH);
  const view = new DataView(bytes.buffer);
  points.forEach((point, i) => {
    const at = i * RECORD_LENGTH;
    view.setInt32(at, Math.round(point.x / SCALE), true);
    view.setInt32(at + 4, Math.round(point.y / SCALE), true);
    view.setInt32(at + 8, Math.round(point.z / SCALE), true);
    view.setUint16(at + 12, first + i, true);
    view.setUint8(at + 14, point.returnNumber | (point.returnCount << 4));
    view.setUint8(at + 15, point.flags ?? 0);
    view.setUint8(at + 16, point.classification);
    view.setFloat64(at + 22, 1000 + first + i, true);
    view.setUint16(at + 30, first + i, true);
  });
  return bytes;
}

function ascii(target: Uint8Array, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) target[offset + i] = text.charCodeAt(i);
}

function vlr(userId: string, recordId: number, data: Uint8Array, extended = false): Uint8Array {
  const header = extended ? 60 : 54;
  const bytes = new Uint8Array(header + data.length);
  const view = new DataView(bytes.buffer);
  ascii(bytes, 2, userId);
  view.setUint16(18, recordId, true);
  if (extended) view.setBigUint64(20, BigInt(data.length), true);
  else view.setUint16(20, data.length, true);
  bytes.set(data, header);
  return bytes;
}

/**
 * A COPC file of the given octree nodes.
 *
 * @param nodes - Each node's points, by key (`depth-x-y-z`).
 * @param cube - Center and half-width of the octree.
 * @param wkt - The coordinate system, or none.
 */
export function copcFile(
  nodes: Record<string, FixturePoint[]>,
  cube: { center: [number, number, number]; radius: number },
  wkt?: string,
): Uint8Array {
  const encoder = lazEncoder();
  const chunks: { key: string; count: number; data: Uint8Array }[] = [];
  let first = 0;
  for (const [key, points] of Object.entries(nodes)) {
    const records = recordsOf(points, first);
    first += points.length;
    // A whole LAZ "file" with no header: eight bytes of chunk table address, the one chunk, the table.
    const laz = encoder.compress_points(new Uint8Array(0), records, 6, EXTRA_BYTES, RECORD_LENGTH);
    const table = Number(new DataView(laz.buffer, laz.byteOffset).getBigInt64(0, true));
    chunks.push({ key, count: points.length, data: laz.slice(8, table) });
  }
  const info = new Uint8Array(160);
  const vlrs = [
    vlr("copc", 1, info),
    vlr("laszip encoded", 22204, encoder.laszip_vlr_data(6, EXTRA_BYTES)),
    ...(wkt ? [vlr("LASF_Projection", 2112, new TextEncoder().encode(`${wkt}\0`))] : []),
  ];
  const pointsAt = vlrs.reduce((sum, bytes) => sum + bytes.length, HEADER);
  let at = pointsAt + 8;
  const hierarchy = new Uint8Array(chunks.length * 32);
  const entries = new DataView(hierarchy.buffer);
  chunks.forEach(({ key, count, data }, i) => {
    key.split("-").forEach((part, k) => entries.setInt32(i * 32 + k * 4, Number(part), true));
    entries.setBigUint64(i * 32 + 16, BigInt(at), true);
    entries.setInt32(i * 32 + 24, data.length, true);
    entries.setInt32(i * 32 + 28, count, true);
    at += data.length;
  });
  const hierarchyAt = at;
  const evlr = vlr("copc", 1000, hierarchy, true);
  const infoView = new DataView(vlrs[0].buffer, 54);
  [...cube.center, cube.radius, 1].forEach((value, i) => infoView.setFloat64(i * 8, value, true));
  infoView.setBigUint64(40, BigInt(hierarchyAt + 60), true);
  infoView.setBigUint64(48, BigInt(hierarchy.length), true);

  const file = new Uint8Array(hierarchyAt + evlr.length);
  const view = new DataView(file.buffer);
  ascii(file, 0, "LASF");
  view.setUint16(6, 0x11, true);
  view.setUint8(24, 1);
  view.setUint8(25, 4);
  ascii(file, 26, "FIXTURE");
  view.setUint16(94, HEADER, true);
  view.setUint32(96, pointsAt, true);
  view.setUint32(100, vlrs.length, true);
  view.setUint8(104, 6 | 0x80);
  view.setUint16(105, RECORD_LENGTH, true);
  for (let axis = 0; axis < 3; axis++) {
    view.setFloat64(131 + axis * 8, SCALE, true);
    view.setFloat64(179 + axis * 16, cube.center[axis] + cube.radius, true);
    view.setFloat64(187 + axis * 16, cube.center[axis] - cube.radius, true);
  }
  view.setBigUint64(235, BigInt(hierarchyAt), true);
  view.setUint32(243, 1, true);
  view.setBigUint64(247, BigInt(first), true);
  let vlrAt = HEADER;
  for (const bytes of vlrs) {
    file.set(bytes, vlrAt);
    vlrAt += bytes.length;
  }
  at = pointsAt + 8;
  for (const { data } of chunks) {
    file.set(data, at);
    at += data.length;
  }
  file.set(evlr, hierarchyAt);
  return file;
}

/** The file `e2e/fixtures/three-points.copc.laz` holds, which the browser test serves. */
export function threePointsFile(): Uint8Array {
  const at = (x: number, y: number, classification: number): FixturePoint => ({
    x,
    y,
    z: 1,
    classification,
    returnNumber: 1,
    returnCount: 1,
  });
  const wkt =
    'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]]';
  return copcFile(
    { "0-0-0-0": [at(5, 51, 2), at(5.2, 51.2, 5), at(5.9, 51.9, 2)] },
    { center: [5, 51, 0], radius: 2 },
    wkt,
  );
}
