const SVG_NS = "http://www.w3.org/2000/svg";

/** A 24×24 icon built from a path (no markup strings). */
export const createIcon = (path: string, className?: string): SVGSVGElement => {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  if (className) svg.setAttribute("class", className);
  const shape = document.createElementNS(SVG_NS, "path");
  shape.setAttribute("d", path);
  svg.append(shape);
  return svg;
};

/**
 * The same icon as markup, for material components that take icon markup. Built only from
 * the component's own constant paths (never from user or team data).
 */
export const iconMarkup = (path: string): string =>
  '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="' + path.replace(/[^MmLlHhVvCcSsQqTtAaZz0-9.,\-\s]/g, "") + '"/></svg>';

export const el =<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

/** A plain round button with an icon and an accessible name. */
export const iconButton = (className: string, path: string, label: string): HTMLButtonElement => {
  const button = el("button", className);
  button.type = "button";
  button.setAttribute("aria-label", label);
  button.title = label;
  button.append(createIcon(path));
  return button;
};
