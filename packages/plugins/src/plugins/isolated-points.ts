/**
 * Finds stray points of a LiDAR cloud: the rule and the defaults LAStools' `lasnoise` made common.
 *
 * Space is cut into cells of {@link CELL_METERS}; a point is isolated when its cell and the 26
 * around it hold {@link ISOLATED_POINTS} points or fewer, itself included.
 */

export const CELL_METERS = 4;
export const ISOLATED_POINTS = 5;

/** Cells along each axis: three of these fit in the 53 bits a number holds exactly. */
const AXIS = 2 ** 17;

type Triple = readonly [number, number, number];

/** Counts points by cell, then tells which are isolated. */
export class PointNeighbors {
  private readonly counts = new Map<number, number>();
  /** The cell counted last: neighbors in a file mostly share one, which saves a look-up each. */
  private lastKey = -1;
  private lastCount = 0;

  /**
   * @param min - The low corner of the cloud.
   * @param cell - The size of a cell along each axis, in the cloud's units.
   */
  constructor(
    private readonly min: Triple,
    private readonly cell: Triple,
  ) {}

  private index(value: number, axis: 0 | 1 | 2): number {
    // From 1, so the cell before the first is still a valid one.
    const index = Math.floor((value - this.min[axis]) / this.cell[axis]) + 1;
    return Math.min(Math.max(index, 1), AXIS - 2);
  }

  private key(x: number, y: number, z: number): number {
    return (this.index(x, 0) * AXIS + this.index(y, 1)) * AXIS + this.index(z, 2);
  }

  add(x: number, y: number, z: number): void {
    const key = this.key(x, y, z);
    if (key !== this.lastKey) {
      if (this.lastKey >= 0) this.counts.set(this.lastKey, this.lastCount);
      this.lastKey = key;
      this.lastCount = this.counts.get(key) ?? 0;
    }
    this.lastCount++;
  }

  /** A test for the points of the cloud, once all are added. */
  isolated(): (x: number, y: number, z: number) => boolean {
    if (this.lastKey >= 0) this.counts.set(this.lastKey, this.lastCount);
    const sparse = new Set<number>();
    for (const [key, count] of this.counts) {
      if (count <= ISOLATED_POINTS && this.around(key) <= ISOLATED_POINTS) sparse.add(key);
    }
    return (x, y, z) => sparse.has(this.key(x, y, z));
  }

  /** How many points a cell and its neighbors hold; it stops counting past the limit. */
  private around(key: number): number {
    let sum = 0;
    for (let x = -1; x <= 1; x++) {
      for (let y = -1; y <= 1; y++) {
        for (let z = -1; z <= 1; z++) {
          sum += this.counts.get(key + (x * AXIS + y) * AXIS + z) ?? 0;
          if (sum > ISOLATED_POINTS) return sum;
        }
      }
    }
    return sum;
  }
}
