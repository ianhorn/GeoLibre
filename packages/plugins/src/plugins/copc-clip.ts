/**
 * Clipping a point cloud or a raster to a polygon, in the file's own coordinates.
 *
 * The polygon is projected once rather than every point back to longitude and latitude, and most
 * octree nodes are settled whole, so only nodes the outline crosses are tested point by point.
 */
import type { Geometry, MultiPolygon, Polygon, Position } from "geojson";

/** An axis-aligned box: `[minX, minY, maxX, maxY]`. */
export type Box = [number, number, number, number];

/** A shape that has an inside. */
export type ClipArea = Polygon | MultiPolygon;

/** Degrees between the points an edge is split at, so it follows its curve once projected. */
const EDGE_STEP = 0.01;
const MAX_EDGE_STEPS = 256;

/**
 * The area a search covered as something to clip by.
 *
 * @param bbox - The search box, `[west, south, east, north]`; west past east crosses 180 degrees.
 * @param shape - The search shape, which wins over the box.
 * @returns The area, or undefined when there is none or it is a point or line, which hold no points.
 */
export function clipAreaOf(
  bbox: readonly number[] | undefined,
  shape: Geometry | undefined,
): ClipArea | undefined {
  if (shape) return shape.type === "Polygon" || shape.type === "MultiPolygon" ? shape : undefined;
  if (!bbox || bbox.length !== 4) return undefined;
  const [west, south, east, north] = bbox;
  const box = (w: number, e: number): Position[][] => [
    [
      [w, south],
      [e, south],
      [e, north],
      [w, north],
      [w, south],
    ],
  ];
  if (west <= east) return { type: "Polygon", coordinates: box(west, east) };
  return { type: "MultiPolygon", coordinates: [box(west, 180), box(-180, east)] };
}

/** The part of a clip that matters to one box of points. */
export type BoxClip = "inside" | "outside" | ((x: number, y: number) => boolean);

/** A clip area in the cloud's coordinates. */
export interface ProjectedClip {
  /** The area's extent. */
  bounds: Box;
  /** What the clip does to points in `box`: keep all, keep none, or a test for each. */
  forBox(box: Box): BoxClip;
}

/** Whether a point is inside, by the even-odd rule over edges stored four numbers each. */
function inside(edges: readonly number[], x: number, y: number): boolean {
  let odd = false;
  for (let i = 0; i < edges.length; i += 4) {
    const y1 = edges[i + 1];
    const y2 = edges[i + 3];
    if (y1 > y === y2 > y) continue;
    const x1 = edges[i];
    if (x < x1 + ((y - y1) / (y2 - y1)) * (edges[i + 2] - x1)) odd = !odd;
  }
  return odd;
}

/**
 * Projects a clip area.
 *
 * @param area - The area in longitude and latitude.
 * @param forward - Longitude and latitude to the cloud's x and y.
 * @returns The clip.
 * @throws If the area falls outside what the projection can express.
 */
export function projectClip(
  area: ClipArea,
  forward: (position: [number, number]) => [number, number],
): ProjectedClip {
  // Holes and separate parts need no special case: the even-odd rule covers both.
  const rings = area.type === "Polygon" ? area.coordinates : area.coordinates.flat();
  const edges: number[] = [];
  for (const ring of rings) {
    let previous: [number, number] | undefined;
    const push = (position: [number, number]): void => {
      const point = forward(position);
      if (!Number.isFinite(point[0]) || !Number.isFinite(point[1])) {
        throw new Error("The area cannot be expressed in the point cloud's coordinates.");
      }
      if (previous) edges.push(previous[0], previous[1], point[0], point[1]);
      previous = point;
    };
    for (let i = 0; i < ring.length; i++) {
      const [x, y] = ring[i];
      if (i > 0) {
        const [fromX, fromY] = ring[i - 1];
        const length = Math.max(Math.abs(x - fromX), Math.abs(y - fromY));
        const steps = Math.min(MAX_EDGE_STEPS, Math.ceil(length / EDGE_STEP));
        for (let step = 1; step < steps; step++) {
          const t = step / steps;
          push([fromX + (x - fromX) * t, fromY + (y - fromY) * t]);
        }
      }
      push([x, y]);
    }
  }
  const bounds: Box = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < edges.length; i += 2) {
    bounds[0] = Math.min(bounds[0], edges[i]);
    bounds[1] = Math.min(bounds[1], edges[i + 1]);
    bounds[2] = Math.max(bounds[2], edges[i]);
    bounds[3] = Math.max(bounds[3], edges[i + 1]);
  }
  return {
    bounds,
    forBox([minX, minY, maxX, maxY]) {
      // Edges level with the box and not wholly left of it: all a ray to the right can cross.
      const level: number[] = [];
      let crossed = false;
      for (let i = 0; i < edges.length; i += 4) {
        const [x1, y1, x2, y2] = [edges[i], edges[i + 1], edges[i + 2], edges[i + 3]];
        if (Math.max(y1, y2) < minY || Math.min(y1, y2) > maxY) continue;
        if (Math.max(x1, x2) < minX) continue;
        level.push(x1, y1, x2, y2);
        if (Math.min(x1, x2) <= maxX) crossed = true;
      }
      if (crossed) return (x, y) => inside(level, x, y);
      return inside(level, (minX + maxX) / 2, (minY + maxY) / 2) ? "inside" : "outside";
    },
  };
}
