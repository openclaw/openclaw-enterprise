import { element } from "./dom.mjs";

export function pluginLogo(fallback: string | SVGElement, source?: string) {
  const frame = element(
    "span",
    { className: "plugin-logo", "aria-hidden": "true" },
    typeof fallback === "string" ? fallback.slice(0, 1).toUpperCase() : fallback,
  );
  if (source) {
    const image = element("img", {
      alt: "",
      decoding: "async",
      loading: "lazy",
      referrerpolicy: "no-referrer",
    });
    image.addEventListener("error", () => image.remove(), { once: true });
    image.src = source;
    frame.append(image);
  }
  return frame;
}
