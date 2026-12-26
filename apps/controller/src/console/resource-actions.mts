const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

// Stroke icons on a 24-unit grid.
const ACTION_ICONS = {
  repository: [
    ["path", { d: "M4 18V5a2 2 0 0 1 2-2h14v13H6a2 2 0 0 0 0 4h14M9 3v7l2-1.5 2 1.5V3" }],
  ],
  server: [["path", { d: "M3 4h18v6H3zM3 14h18v6H3zM7 7h1M7 17h1" }]],
  remove: [["path", { d: "M5 5l14 14M19 5 5 19" }]],
  stop: [["rect", { x: 6, y: 6, width: 12, height: 12, rx: 1.5 }]],
  delete: [
    ["path", { d: "M4 7h16" }],
    ["path", { d: "M10 11v6M14 11v6" }],
    ["path", { d: "M6 7l1 13h10l1-13" }],
    ["path", { d: "M9 7V4h6v3" }],
  ],
} as const;

export function resourceActionIcon(name: keyof typeof ACTION_ICONS) {
  const svg = document.createElementNS(SVG_NAMESPACE, "svg");
  const attributes = {
    class: "action-icon",
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": 2,
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
    focusable: "false",
  };
  for (const [key, value] of Object.entries(attributes)) {
    svg.setAttribute(key, String(value));
  }
  for (const [tag, shapeAttributes] of ACTION_ICONS[name]) {
    const shape = document.createElementNS(SVG_NAMESPACE, tag);
    for (const [key, value] of Object.entries(shapeAttributes)) {
      shape.setAttribute(key, String(value));
    }
    svg.append(shape);
  }
  return svg;
}
