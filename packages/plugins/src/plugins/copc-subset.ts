/**
 * Reading only the wanted points of a remote COPC file and writing them as LAZ.
 *
 * The octree tells which parts of the file a clip area touches, so only those are fetched. Class
 * and return cannot be told without decoding, so they shrink the result but not the transfer. The
 * point records are copied byte for byte, extra bytes included; only the header is rewritten.
 *
 * It runs in `copc-subset.worker.ts`; the reader, decoder and encoder are passed in so it can be
 * tested without a browser.
 */
import type { Copc as CopcFile, Hierarchy, Las as LasTypes } from "copc";
import proj4 from "proj4";
import { type Box, type ClipArea, projectClip, type ProjectedClip } from "./copc-clip";
import { CELL_METERS, PointNeighbors } from "./isolated-points";
import {
  extractProjcsFromWkt,
  type LazEncoder,
  verticalUnitFactor,
} from "./point-cloud-annotation/las-writer";
import { INVALID_RETURN, OVERLAP_FLAG, type PointFilter, pointFilterTables } from "./point-filter";

/** Most bytes of uncompressed points one result may hold: they are in memory until compressed. */
export const MAX_SUBSET_BYTES = 1024 ** 3;

/** Nodes this close together in the file are fetched with one request, up to a size. */
const MAX_GAP_BYTES = 64 * 1024;
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const PARALLEL_REQUESTS = 6;

/** Why a subset could not be made, for the panel to put in the user's language. */
export type CopcSubsetProblem = "not-copc" | "no-crs" | "too-large";

export class CopcSubsetError extends Error {
  constructor(
    readonly problem: CopcSubsetProblem,
    message: string,
  ) {
    super(message);
    this.name = "CopcSubsetError";
  }
}

/** What to take from a file. */
export interface CopcSubsetRequest {
  filter: PointFilter;
  clip?: ClipArea;
}

/** The parts of the `copc` package used here. */
export interface CopcLibrary {
  Copc: typeof CopcFile;
  Las: typeof LasTypes;
}

export interface CopcSubsetTools {
  /** Reads bytes `begin` up to but not including `end` of the file. */
  read: (begin: number, end: number) => Promise<Uint8Array>;
  copc: CopcLibrary;
  /** An instance of `laz-perf`. */
  lazPerf: unknown;
  encoder: LazEncoder;
  /** Bytes of points handled so far, and how many there are to handle. */
  onProgress?: (done: number, total: number) => void;
  /** Overrides {@link MAX_SUBSET_BYTES} (tests). */
  maxBytes?: number;
}

export interface CopcSubset {
  /** The LAZ file, or null when no point was kept. */
  data: Uint8Array | null;
  kept: number;
  /** Points left out only because their return number is not valid. */
  invalidReturns: number;
  /** Points left out only because they are isolated. */
  isolated: number;
}

interface Node {
  offset: number;
  length: number;
  count: number;
  clip: "inside" | ((x: number, y: number) => boolean);
}

const METERS_PER_DEGREE = 111_320;
const HEADER_SIZE = 375;
const VLR_HEADER_SIZE = 54;
const LASZIP_USER = "laszip encoded";

/** The horizontal footprint of an octree node, a little wide to allow for rounded coordinates. */
function nodeBox(cube: readonly number[], key: string, margin: number): Box {
  const [depth, x, y] = key.split("-").map(Number);
  const size = (cube[3] - cube[0]) / 2 ** depth;
  const minX = cube[0] + x * size;
  const minY = cube[1] + y * size;
  return [minX - margin, minY - margin, minX + size + margin, minY + size + margin];
}

/** The nodes to read, in file order. Branches the clip misses are not even listed. */
async function wantedNodes(
  file: CopcFile,
  clip: ProjectedClip | null,
  tools: CopcSubsetTools,
): Promise<Node[]> {
  const { cube } = file.info;
  const margin = 2 * Math.max(file.header.scale[0], file.header.scale[1]);
  const nodes: Node[] = [];
  const clipOf = (key: string) => (clip ? clip.forBox(nodeBox(cube, key, margin)) : "inside");
  let pages: Hierarchy.Page[] = [file.info.rootHierarchyPage];
  while (pages.length) {
    const next: Hierarchy.Page[] = [];
    for (const page of pages) {
      const tree = await tools.copc.Copc.loadHierarchyPage(tools.read, page);
      for (const [key, node] of Object.entries(tree.nodes)) {
        if (!node?.pointCount) continue;
        const nodeClip = clipOf(key);
        if (nodeClip === "outside") continue;
        nodes.push({
          offset: node.pointDataOffset,
          length: node.pointDataLength,
          count: node.pointCount,
          clip: nodeClip,
        });
      }
      for (const [key, sub] of Object.entries(tree.pages)) {
        if (sub && clipOf(key) !== "outside") next.push(sub);
      }
    }
    pages = next;
  }
  return nodes.sort((a, b) => a.offset - b.offset);
}

/** Groups nodes that lie together in the file, so thousands of them do not each cost a request. */
function requestsFor(nodes: readonly Node[]): Node[][] {
  const groups: Node[][] = [];
  let end = 0;
  for (const node of nodes) {
    const group = groups.at(-1);
    const nodeEnd = node.offset + node.length;
    if (
      group &&
      node.offset - end <= MAX_GAP_BYTES &&
      nodeEnd - group[0].offset <= MAX_REQUEST_BYTES
    ) {
      group.push(node);
    } else {
      groups.push([node]);
    }
    end = nodeEnd;
  }
  return groups;
}

/** A converter from longitude and latitude to the file's coordinates. */
function clipFor(file: CopcFile, area: ClipArea): ProjectedClip {
  let forward: (position: [number, number]) => [number, number];
  try {
    if (!file.wkt) throw new Error("no WKT");
    const converter = proj4("EPSG:4326", extractProjcsFromWkt(file.wkt));
    forward = (position) => converter.forward(position) as [number, number];
    // A definition proj4 only half understands fails here rather than on the first point.
    forward([0, 0]);
  } catch {
    throw new CopcSubsetError("no-crs", "The file has no coordinate system that can be read.");
  }
  return projectClip(area, forward);
}

/** Counts the points around each point, in cells sized for the units of the file. */
function neighborsFor(file: CopcFile): PointNeighbors {
  const { cube } = file.info;
  try {
    if (!file.wkt) throw new Error("no WKT");
    const projection = new proj4.Proj(extractProjcsFromWkt(file.wkt)) as unknown as {
      projName?: string;
      to_meter?: number;
    };
    const height = CELL_METERS / verticalUnitFactor(file.wkt);
    let width = CELL_METERS / (projection.to_meter ?? 1);
    let depth = width;
    if (projection.projName === "longlat") {
      depth = CELL_METERS / METERS_PER_DEGREE;
      width = depth / Math.max(Math.cos((((cube[1] + cube[4]) / 2) * Math.PI) / 180), 0.01);
    }
    if (!(width > 0 && Number.isFinite(width))) throw new Error("no unit");
    return new PointNeighbors([cube[0], cube[1], cube[2]], [width, depth, height]);
  } catch {
    throw new CopcSubsetError("no-crs", "The file has no coordinate system that can be read.");
  }
}

/** The records to carry over: all but those that describe the octree and the old compression. */
async function keptVlrs(
  file: CopcFile,
  tools: CopcSubsetTools,
): Promise<{ userId: string; recordId: number; description: string; data: Uint8Array }[]> {
  const kept = [];
  for (const vlr of file.vlrs) {
    // A longer extended record does not fit the ordinary kind; none that readers rely on is.
    if (vlr.userId === "copc" || vlr.userId === LASZIP_USER || vlr.contentLength > 0xffff) continue;
    const data = await tools.copc.Las.Vlr.fetch(tools.read, vlr);
    kept.push({
      userId: vlr.userId,
      recordId: vlr.recordId,
      description: vlr.description,
      data,
    });
  }
  return kept;
}

function writeAscii(target: Uint8Array, offset: number, text: string, length: number): void {
  for (let i = 0; i < length; i++) {
    target[offset + i] = i < text.length ? text.charCodeAt(i) & 0x7f : 0;
  }
}

/** What the header says about the points kept. */
interface PointSummary {
  count: number;
  /** Lowest and highest stored x, y and z, before scale and offset. */
  min: [number, number, number];
  max: [number, number, number];
  byReturn: number[];
}

/** The source header changed to describe the kept points, and the records after it. */
function lazPrefix(
  sourceHeader: Uint8Array,
  file: CopcFile,
  vlrs: Awaited<ReturnType<typeof keptVlrs>>,
  summary: PointSummary,
): Uint8Array {
  const size = vlrs.reduce((sum, vlr) => sum + VLR_HEADER_SIZE + vlr.data.length, HEADER_SIZE);
  const prefix = new Uint8Array(size);
  prefix.set(sourceHeader.subarray(0, HEADER_SIZE));
  const view = new DataView(prefix.buffer);
  // Some readers know a LAZ file by "laszip" in this field.
  writeAscii(prefix, 58, "GeoLibre (LASzip)", 32);
  view.setUint16(94, HEADER_SIZE, true);
  view.setUint32(96, size, true);
  view.setUint32(100, vlrs.length, true);
  view.setUint8(104, file.header.pointDataRecordFormat | 0x80);
  // The legacy counts stay 0, as LAS 1.4 asks for point formats 6 and up.
  prefix.fill(0, 107, 131);
  const { scale, offset } = file.header;
  for (let axis = 0; axis < 3; axis++) {
    view.setFloat64(179 + axis * 16, summary.max[axis] * scale[axis] + offset[axis], true);
    view.setFloat64(187 + axis * 16, summary.min[axis] * scale[axis] + offset[axis], true);
  }
  // No waveforms and no extended records follow the points.
  prefix.fill(0, 227, 247);
  view.setBigUint64(247, BigInt(summary.count), true);
  summary.byReturn.forEach((count, i) => view.setBigUint64(255 + i * 8, BigInt(count), true));
  let at = HEADER_SIZE;
  for (const vlr of vlrs) {
    writeAscii(prefix, at + 2, vlr.userId, 16);
    view.setUint16(at + 18, vlr.recordId, true);
    view.setUint16(at + 20, vlr.data.length, true);
    writeAscii(prefix, at + 22, vlr.description, 32);
    prefix.set(vlr.data, at + VLR_HEADER_SIZE);
    at += VLR_HEADER_SIZE + vlr.data.length;
  }
  return prefix;
}

/**
 * Makes a LAZ file of the points of a COPC file that pass a filter and lie in an area.
 *
 * @param request - The filter and the area.
 * @param tools - The reader, decoder and encoder.
 * @returns The file and what was kept.
 * @throws CopcSubsetError for a file that is not COPC, cannot be clipped, or keeps too many points.
 */
export async function subsetCopc(
  request: CopcSubsetRequest,
  tools: CopcSubsetTools,
): Promise<CopcSubset> {
  const { Copc, Las } = tools.copc;
  const sourceHeader = await tools.read(0, HEADER_SIZE + VLR_HEADER_SIZE);
  // COPC requires its own record to come first, so the start of the file settles what it is.
  const signature = String.fromCharCode(...sourceHeader.subarray(0, 4));
  const firstUser = String.fromCharCode(...sourceHeader.subarray(HEADER_SIZE + 2, HEADER_SIZE + 6));
  if (signature !== "LASF" || firstUser !== "copc") {
    throw new CopcSubsetError("not-copc", "The file is not a COPC point cloud.");
  }
  const file = await Copc.create(tools.read);
  const { header } = file;
  const recordLength = header.pointDataRecordLength;
  const clip = request.clip ? clipFor(file, request.clip) : null;
  const nodes = await wantedNodes(file, clip, tools);

  const maxBytes = tools.maxBytes ?? MAX_SUBSET_BYTES;
  const candidateBytes = nodes.reduce((sum, node) => sum + node.count, 0) * recordLength;
  // Room for every candidate, or up to the limit: untouched pages of it cost nothing.
  const points = new Uint8Array(Math.min(candidateBytes, maxBytes));
  const tables = pointFilterTables(request.filter);
  const dropOverlap = request.filter.exclude?.includes("overlap") ?? false;
  const neighbors = request.filter.exclude?.includes("isolated") ? neighborsFor(file) : null;
  const [scaleX, scaleY, scaleZ] = header.scale;
  const [offsetX, offsetY, offsetZ] = header.offset;
  const min: PointSummary["min"] = [Infinity, Infinity, Infinity];
  const max: PointSummary["max"] = [-Infinity, -Infinity, -Infinity];
  const byReturn = new Array<number>(15).fill(0);
  let kept = 0;
  let invalidReturns = 0;
  let isolated = 0;

  const total = nodes.reduce((sum, node) => sum + node.length, 0);
  let done = 0;
  tools.onProgress?.(0, total);

  /** Copies the wanted records of one decoded node to the end of `points`. */
  const take = (records: Uint8Array, node: Node): void => {
    const view = new DataView(records.buffer, records.byteOffset, records.byteLength);
    const test = typeof node.clip === "function" ? node.clip : null;
    for (let at = 0; at < records.length; at += recordLength) {
      const x = view.getInt32(at, true) * scaleX + offsetX;
      const y = view.getInt32(at + 4, true) * scaleY + offsetY;
      // Every point counts as a neighbor, also one that is itself left out.
      neighbors?.add(x, y, view.getInt32(at + 8, true) * scaleZ + offsetZ);
      if (!tables.classes[records[at + 16]]) continue;
      if (dropOverlap && records[at + 15] & OVERLAP_FLAG) continue;
      const verdict = tables.returns[records[at + 14]];
      if (!verdict) continue;
      if (test && !test(x, y)) continue;
      if (verdict === INVALID_RETURN) {
        invalidReturns++;
        continue;
      }
      const to = kept * recordLength;
      if (to + recordLength > points.length) {
        throw new CopcSubsetError("too-large", "Too many points to hold in memory.");
      }
      points.set(records.subarray(at, at + recordLength), to);
      kept++;
    }
  };

  /** Drops the isolated points from `points`, closing the gaps. */
  const dropIsolated = (isIsolated: (x: number, y: number, z: number) => boolean): void => {
    const view = new DataView(points.buffer);
    let to = 0;
    for (let at = 0; at < kept * recordLength; at += recordLength) {
      const x = view.getInt32(at, true) * scaleX + offsetX;
      const y = view.getInt32(at + 4, true) * scaleY + offsetY;
      if (isIsolated(x, y, view.getInt32(at + 8, true) * scaleZ + offsetZ)) {
        isolated++;
        continue;
      }
      if (to !== at) points.copyWithin(to, at, at + recordLength);
      to += recordLength;
    }
    kept = to / recordLength;
  };

  /** What the header says of the points: their extent and how many there are of each return. */
  const summarize = (): void => {
    const view = new DataView(points.buffer);
    for (let at = 0; at < kept * recordLength; at += recordLength) {
      for (let axis = 0; axis < 3; axis++) {
        const value = view.getInt32(at + axis * 4, true);
        if (value < min[axis]) min[axis] = value;
        if (value > max[axis]) max[axis] = value;
      }
      const number = points[at + 14] & 15;
      if (number) byReturn[number - 1]++;
    }
  };

  // Fetched a few ahead, handled in file order: the result does not depend on the network.
  const groups = requestsFor(nodes);
  const fetchGroup = (group: Node[]): Promise<Uint8Array> => {
    const last = group[group.length - 1];
    const bytes = tools.read(group[0].offset, last.offset + last.length);
    // Awaited in turn below; a failure before then must not count as unhandled.
    bytes.catch(() => undefined);
    return bytes;
  };
  const ahead: Promise<Uint8Array>[] = [];
  for (let i = 0; i < groups.length; i++) {
    while (ahead.length < PARALLEL_REQUESTS && i + ahead.length < groups.length) {
      ahead.push(fetchGroup(groups[i + ahead.length]));
    }
    const bytes = await (ahead.shift() as Promise<Uint8Array>);
    for (const node of groups[i]) {
      const start = node.offset - groups[i][0].offset;
      const records = await Las.PointData.decompressChunk(
        bytes.subarray(start, start + node.length),
        {
          pointCount: node.count,
          pointDataRecordFormat: header.pointDataRecordFormat,
          pointDataRecordLength: recordLength,
        },
        tools.lazPerf as Parameters<typeof Las.PointData.decompressChunk>[2],
      );
      take(records, node);
      done += node.length;
      tools.onProgress?.(done, total);
    }
  }
  if (neighbors) dropIsolated(neighbors.isolated());
  if (!kept) return { data: null, kept, invalidReturns, isolated };
  summarize();

  const format = header.pointDataRecordFormat;
  const extraBytes = recordLength - ({ 6: 30, 7: 36, 8: 38 }[format] ?? recordLength);
  const vlrs = await keptVlrs(file, tools);
  vlrs.push({
    userId: LASZIP_USER,
    recordId: 22204,
    description: "laz-rs",
    data: tools.encoder.laszip_vlr_data(format, extraBytes),
  });
  const prefix = lazPrefix(sourceHeader, file, vlrs, { count: kept, min, max, byReturn });
  const data = tools.encoder.compress_points(
    prefix,
    points.subarray(0, kept * recordLength),
    format,
    extraBytes,
    recordLength,
  );
  return { data, kept, invalidReturns, isolated };
}
