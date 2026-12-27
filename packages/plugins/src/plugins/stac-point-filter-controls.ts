/** The STAC panel's point filter: which points of a COPC download to keep. */
import {
  CLASS_CHOICES,
  type Exclusion,
  EXCLUSIONS,
  isFiltering,
  MANY_RETURNS,
  OTHER_CLASSES,
  type PointFilter,
  RETURN_COUNT_CHOICES,
  RETURN_GROUPS,
  type ReturnGroup,
} from "./point-filter";

/** The strings the controls show, from the panel's label set. */
export interface PointFilterLabels {
  pointFilter: string;
  pointFilterActive: string;
  pointFilterHint: string;
  pointFilterClasses: string;
  /** The button that turns on the choice of returns, and the title of the choice. */
  pointFilterByReturn: string;
  pointFilterReturns: string;
  /** The same for the number of returns. */
  pointFilterByCount: string;
  pointFilterCounts: string;
  pointFilterOptionalHint: string;
  pointFilterAll: string;
  pointFilterNone: string;
  /** A name for each of {@link CLASS_CHOICES}, in order. */
  pointFilterClassNames: readonly string[];
  pointFilterReturnNames: Readonly<Record<ReturnGroup, string>>;
  /** The title of the points to leave out, and a name and an explanation for each kind. */
  pointFilterExclude: string;
  pointFilterExcludeNames: Readonly<Record<Exclusion, string>>;
  pointFilterExcludeHints: Readonly<Record<Exclusion, string>>;
  pointFilterClip: string;
  pointFilterClipHint: string;
  pointFilterClipUnavailable: string;
}

export interface PointFilterControls {
  element: HTMLElement;
  /** The rules as ticked. A list with everything ticked is no rule. */
  filter: () => PointFilter;
  /** Whether to clip: ticked, and there is an area to clip to. */
  clip: () => boolean;
  /** Says whether the last search had an area to clip to. */
  setClipAvailable: (available: boolean) => void;
}

/** Lists laid out across the panel: columns as far as there is room, or one row that wraps. */
const COLUMNS =
  "display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:3px 10px;";
const ROW = "display:flex;flex-wrap:wrap;gap:3px 14px;";

/** A checkbox and its name. */
function checkRow(label: string, checked: boolean, onChange: () => void) {
  const row = document.createElement("label");
  row.style.cssText = "display:flex;gap:5px;align-items:start;cursor:pointer;min-width:0;";
  const box = document.createElement("input");
  box.type = "checkbox";
  box.checked = checked;
  box.addEventListener("change", onChange);
  const text = document.createElement("span");
  text.textContent = label;
  row.append(box, text);
  return { row, box };
}

/** A titled list of checkboxes, with buttons that tick or clear them all. */
function checkList<T>(
  title: string,
  entries: readonly { value: T; label: string }[],
  labels: PointFilterLabels,
  style: { label: string; button: string },
  onChange: () => void,
  layout = ROW,
): { element: HTMLElement; chosen: () => T[] | undefined } {
  const element = document.createElement("fieldset");
  element.style.cssText = "border:0;margin:0;padding:0;min-width:0;";
  const heading = document.createElement("div");
  heading.style.cssText = "display:flex;gap:6px;align-items:center;margin-block-end:3px;";
  const legend = document.createElement("span");
  legend.textContent = title;
  legend.style.cssText = `${style.label}margin-inline-end:auto;`;
  element.setAttribute("aria-label", title);
  heading.append(legend);
  const boxes = entries.map(({ value, label }) => ({ value, ...checkRow(label, true, onChange) }));
  for (const [label, checked] of [
    [labels.pointFilterAll, true],
    [labels.pointFilterNone, false],
  ] as const) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.setAttribute("aria-label", `${title}: ${label}`);
    button.style.cssText = `${style.button}padding:1px 7px;font-size:10px;`;
    button.addEventListener("click", () => {
      for (const { box } of boxes) box.checked = checked;
      onChange();
    });
    heading.append(button);
  }
  const grid = document.createElement("div");
  grid.style.cssText = layout;
  grid.append(...boxes.map(({ row }) => row));
  element.append(heading, grid);
  return {
    element,
    chosen: () => {
      const ticked = boxes.filter(({ box }) => box.checked).map(({ value }) => value);
      return ticked.length === boxes.length ? undefined : ticked;
    },
  };
}

/** A button that turns a list on and off. Off, the list is hidden and is no rule. */
function optionalList<T>(
  label: string,
  hint: string,
  list: { element: HTMLElement; chosen: () => T[] | undefined },
  style: { button: string },
  onChange: () => void,
): { button: HTMLButtonElement; chosen: () => T[] | undefined } {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.title = hint;
  let on = false;
  const show = (): void => {
    button.setAttribute("aria-pressed", String(on));
    button.style.cssText =
      `${style.button}padding:3px 9px;font-size:11px;` +
      (on ? "background:hsl(var(--primary));color:hsl(var(--primary-foreground));" : "");
    list.element.style.display = on ? "" : "none";
  };
  button.addEventListener("click", () => {
    on = !on;
    show();
    onChange();
  });
  show();
  return { button, chosen: () => (on ? list.chosen() : undefined) };
}

/**
 * Builds the controls, open and keeping every point.
 *
 * @param labels - The strings to show.
 * @param style - The panel's label, button and section styles.
 * @returns The element and what it is set to.
 */
export function buildPointFilterControls(
  labels: PointFilterLabels,
  style: { label: string; button: string; section: string },
): PointFilterControls {
  const element = document.createElement("details");
  element.open = true;
  element.style.cssText = style.section;
  const summary = document.createElement("summary");
  summary.style.cssText = "cursor:pointer;";
  summary.title = labels.pointFilterHint;
  const body = document.createElement("div");
  body.style.cssText = "display:flex;flex-direction:column;gap:8px;padding-block:6px;";

  const clipRow = document.createElement("label");
  clipRow.style.cssText = "display:flex;gap:5px;align-items:center;cursor:pointer;";
  const clipBox = document.createElement("input");
  clipBox.type = "checkbox";
  const clipText = document.createElement("span");
  clipText.textContent = labels.pointFilterClip;
  clipRow.append(clipBox, clipText);

  // The summary says when a filter is set, so one left on is not a surprise with the list closed.
  const update = (): void => {
    summary.textContent =
      isFiltering(filter()) || clip() ? labels.pointFilterActive : labels.pointFilter;
  };
  const classes = checkList(
    labels.pointFilterClasses,
    CLASS_CHOICES.map((value) => ({
      value,
      // The code goes with the name: it is what other LiDAR software shows.
      label: `${value === OTHER_CLASSES ? `${value}–255` : value} ${labels.pointFilterClassNames[value]}`,
    })),
    labels,
    style,
    update,
    COLUMNS,
  );
  const returnList = checkList(
    labels.pointFilterReturns,
    RETURN_GROUPS.map((value) => ({ value, label: labels.pointFilterReturnNames[value] })),
    labels,
    style,
    update,
  );
  const countList = checkList(
    labels.pointFilterCounts,
    RETURN_COUNT_CHOICES.map((value) => ({
      value,
      label: value === MANY_RETURNS ? `${value}–15` : String(value),
    })),
    labels,
    style,
    update,
  );
  const hint = labels.pointFilterOptionalHint;
  const returns = optionalList(labels.pointFilterByReturn, hint, returnList, style, update);
  const counts = optionalList(labels.pointFilterByCount, hint, countList, style, update);
  const options = document.createElement("div");
  options.style.cssText = "display:flex;flex-wrap:wrap;gap:6px;";
  options.append(returns.button, counts.button);
  const exclusions = document.createElement("fieldset");
  exclusions.style.cssText = "border:0;margin:0;padding:0;min-width:0;";
  exclusions.setAttribute("aria-label", labels.pointFilterExclude);
  const exclusionTitle = document.createElement("div");
  exclusionTitle.textContent = labels.pointFilterExclude;
  exclusionTitle.style.cssText = `${style.label}margin-block-end:3px;`;
  const exclusionRow = document.createElement("div");
  exclusionRow.style.cssText = ROW;
  const exclusionBoxes = EXCLUSIONS.map((value) => {
    const { row, box } = checkRow(labels.pointFilterExcludeNames[value], false, update);
    row.title = labels.pointFilterExcludeHints[value];
    exclusionRow.append(row);
    return { value, box };
  });
  exclusions.append(exclusionTitle, exclusionRow);
  const filter = (): PointFilter => {
    const exclude = exclusionBoxes.filter(({ box }) => box.checked).map(({ value }) => value);
    const byClass = classes.chosen();
    const byReturn = returns.chosen();
    const byCount = counts.chosen();
    return {
      ...(byClass ? { classes: byClass } : {}),
      ...(byReturn ? { returns: byReturn } : {}),
      ...(byCount ? { returnCounts: byCount } : {}),
      ...(exclude.length ? { exclude } : {}),
    };
  };
  const clip = (): boolean => clipBox.checked && !clipBox.disabled;
  const setClipAvailable = (available: boolean): void => {
    clipBox.disabled = !available;
    clipRow.style.opacity = available ? "1" : "0.5";
    clipRow.title = available ? labels.pointFilterClipHint : labels.pointFilterClipUnavailable;
    update();
  };
  clipBox.addEventListener("change", update);
  setClipAvailable(false);
  body.append(classes.element, options, returnList.element, countList.element, exclusions, clipRow);
  element.append(summary, body);
  return { element, filter, clip, setClipAvailable };
}
