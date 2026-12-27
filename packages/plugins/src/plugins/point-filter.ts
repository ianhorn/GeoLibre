/**
 * Which points of a LiDAR cloud to keep: by LAS classification, by return, and by how many returns
 * the pulse had.
 *
 * Pure rules on the bytes of LAS point formats 6 to 8, the only ones COPC allows. The returns are
 * four disjoint groups: a pulse with one return is *single*; otherwise its first return is *first*,
 * its last is *last* and any between are *intermediate*. "Last returns" in the usual sense, which
 * counts pulses with one return, is single and last together.
 */

/** A group of returns. */
export type ReturnGroup = "single" | "first" | "intermediate" | "last";

/** Every return group, in the order the panel lists them. */
export const RETURN_GROUPS: readonly ReturnGroup[] = ["single", "first", "intermediate", "last"];

/** The highest class the ASPRS standard names (LAS 1.4 R15). */
export const LAST_NAMED_CLASS = 22;

/** Stands for every class past the named ones: reserved (23 to 63) and user-defined (64 to 255). */
export const OTHER_CLASSES = LAST_NAMED_CLASS + 1;

/** The choices of class: each named class, then {@link OTHER_CLASSES}. */
export const CLASS_CHOICES: readonly number[] = Array.from(
  { length: OTHER_CLASSES + 1 },
  (_, code) => code,
);

/** Stands for every number of returns from here to 15, the most a point can record. */
export const MANY_RETURNS = 8;

/** The choices of number of returns: each one below {@link MANY_RETURNS}, then that. */
export const RETURN_COUNT_CHOICES: readonly number[] = Array.from(
  { length: MANY_RETURNS },
  (_, index) => index + 1,
);

/** Points to leave out whatever their class and return: see {@link PointFilter.exclude}. */
export type Exclusion = "overlap" | "noise" | "isolated";

/** Every exclusion, in the order the panel lists them. */
export const EXCLUSIONS: readonly Exclusion[] = ["overlap", "noise", "isolated"];

/** The classes ASPRS gives noise: low point and high noise. */
const NOISE_CLASSES = [7, 18];
/** Overlap was a class before LAS 1.4 made it a flag, and converted files may still use it. */
const OVERLAP_CLASS = 12;
/** The overlap flag, in the byte after the return byte. */
export const OVERLAP_FLAG = 8;

/** What to keep: points every part allows. A part left out keeps everything. */
export interface PointFilter {
  /** Entries of {@link CLASS_CHOICES} to keep. */
  classes?: readonly number[];
  returns?: readonly ReturnGroup[];
  /** Entries of {@link RETURN_COUNT_CHOICES} to keep. */
  returnCounts?: readonly number[];
  /**
   * What to leave out: points flagged as flight line overlap, points of a noise class, or points
   * with next to none around them (`isolated-points.ts`).
   */
  exclude?: readonly Exclusion[];
}

/**
 * Whether a filter would keep no point of any cloud: nothing chosen, or a choice of returns and of
 * their number that no point can meet, such as single returns of pulses with two.
 */
export function keepsNothing(filter: PointFilter): boolean {
  const { classes, returns } = pointFilterTables(filter);
  return !classes.includes(1) || !returns.includes(1);
}

/** Whether a filter has any rule at all. */
export function isFiltering(filter: PointFilter): boolean {
  return Boolean(filter.classes || filter.returns || filter.returnCounts || filter.exclude?.length);
}

/**
 * The group of a return.
 *
 * @param number - The return's number, from 1.
 * @param count - How many returns its pulse had.
 * @returns The group, or null when the two do not describe a return.
 */
export function returnGroup(number: number, count: number): ReturnGroup | null {
  if (number < 1 || count < 1 || number > count) return null;
  if (count === 1) return "single";
  if (number === 1) return "first";
  return number === count ? "last" : "intermediate";
}

/** A return byte whose numbers do not describe a return. */
export const INVALID_RETURN = 2;

/** A filter as two look-up tables, one step per point each. */
export interface PointFilterTables {
  /** By classification byte: 1 to keep. */
  classes: Uint8Array;
  /** By return byte (number in the low four bits, count in the high): 1 to keep, or {@link INVALID_RETURN}. */
  returns: Uint8Array;
}

/**
 * Builds the tables of a filter. A point with no valid return number is in no group, so choosing
 * by return or by number of returns leaves it out; it is marked apart so the caller can say so.
 */
export function pointFilterTables(filter: PointFilter): PointFilterTables {
  const classes = new Uint8Array(256);
  const chosen = new Set(filter.classes ?? CLASS_CHOICES);
  for (let code = 0; code < 256; code++) {
    classes[code] = chosen.has(Math.min(code, OTHER_CLASSES)) ? 1 : 0;
  }
  if (filter.exclude?.includes("noise")) for (const code of NOISE_CLASSES) classes[code] = 0;
  if (filter.exclude?.includes("overlap")) classes[OVERLAP_CLASS] = 0;
  const returns = new Uint8Array(256).fill(1);
  if (filter.returns || filter.returnCounts) {
    const groups = new Set(filter.returns ?? RETURN_GROUPS);
    const counts = new Set(filter.returnCounts ?? RETURN_COUNT_CHOICES);
    for (let byte = 0; byte < 256; byte++) {
      const count = byte >> 4;
      const group = returnGroup(byte & 15, count);
      if (group === null) returns[byte] = INVALID_RETURN;
      else returns[byte] = groups.has(group) && counts.has(Math.min(count, MANY_RETURNS)) ? 1 : 0;
    }
  }
  return { classes, returns };
}

/**
 * The name of a filtered cloud: `tile.copc.laz` becomes `tile.filtered.laz`, or `tile.clipped.laz`
 * when it was only clipped. The result is a plain LAZ file, so `.copc` goes.
 */
export function filteredFileName(fileName: string, filtered: boolean): string {
  const stem = fileName.replace(/(\.copc)?\.la[sz]$/i, "");
  return `${stem}.${filtered ? "filtered" : "clipped"}.laz`;
}
